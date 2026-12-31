'use strict';
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { isIPv4 } = require('node:net');
const run = promisify(execFile);

// One hidden worker per call. Only the OS can select a target. No profile name,
// gateway, adapter ID or connection identifiers leave the worker.
const windows = String.raw`
$ErrorActionPreference = 'Stop'
$ping = New-Object System.Net.NetworkInformation.Ping
$last = ''
while ($null -ne [Console]::ReadLine()) {
    try {
        $network = [Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]::GetInternetConnectionProfile()
        if (!$network.NetworkAdapter) { throw 'no profile' }
        $id = $network.NetworkAdapter.NetworkAdapterId
        $nic = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { [guid]$_.Id -eq $id } | Select-Object -First 1
        if (!$nic -or $nic.OperationalStatus -ne 'Up') { throw 'no interface' }
        $type = 'unknown'
        $bars = $null
        if ($network.IsWlanConnectionProfile) {
            $type = 'wifi'
            try { $bars = $network.GetSignalBars() } catch {}
        } elseif ($nic.NetworkInterfaceType -eq 'Ethernet') {
            $type = 'ethernet'
        }
        $ip = $nic.GetIPProperties()
        $gateway = @($ip.GatewayAddresses | ForEach-Object { $_.Address } | Where-Object { $_.AddressFamily -eq 'InterNetwork' -and $_.ToString() -ne '0.0.0.0' })
        if ($type -eq 'unknown' -or $gateway.Count -ne 1) { throw 'ambiguous route' }
        $key = "$id/$($gateway[0])/$($ip.UnicastAddresses.Address -join ',')"
        if ($key -ne $last) {
            $adapter = Get-NetAdapter -InterfaceIndex $ip.GetIPv4Properties().Index -ErrorAction Stop
            if (!$adapter.HardwareInterface) { throw 'virtual' }
        }
        $result = $ping.Send($gateway[0],650)
        $ms = $null
        if ($result.Status -eq 'Success') { $ms = $result.RoundtripTime }
        elseif ($result.Status -ne 'TimedOut') { throw 'unavailable' }
        [Console]::WriteLine((@{ kind=$type; bars=$bars; ms=$ms; reset=($key -ne $last) } | ConvertTo-Json -Compress))
        $last = $key
    } catch {
        $last = ''
        [Console]::WriteLine('{}')
    }
}
$ping.Dispose()
`;

function windowsProbe(onSample, onClose) {
    const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(exe, ['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(windows,'utf16le').toString('base64')],
        {windowsHide:true, stdio:['pipe','pipe','ignore']});
    let buf = '';
    child.stdout.setEncoding('utf8').on('data', part => {
        buf += part;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
            try { onSample(JSON.parse(line)); } catch { onSample({}); }
        }
    });
    child.stdin.on('error', onClose);
    child.once('error', onClose);
    child.once('close', onClose);
    return {tick:() => child.stdin.write('1\n'), stop:() => child.kill()};
}

// macOS exposes signal strength as RSSI. Map it to approximate bars locally.
function macProbe(onSample) {
    let key, stopped = false, controller, ports, refreshed = 0;
    const exec = async (file, args) => (await run(file, args, {
        signal:controller.signal, timeout:1600, env:{...process.env, LC_ALL:'C'},
    })).stdout;
    async function tick() {
        controller = new AbortController();
        try {
            const route = await exec('/sbin/route', ['-n','get','default']);
            const gateway = /gateway:\s*([^\s]+)/.exec(route)?.[1];
            const iface = /interface:\s*(en\d+)\b/.exec(route)?.[1];
            if (!iface || !isIPv4(gateway) || gateway === '0.0.0.0') throw Error();
            if (!ports || Date.now()-refreshed>60000) {
                ports = await exec('/usr/sbin/networksetup',['-listallhardwareports']);
                refreshed = Date.now();
            }
            const port = ports.split(/\n\s*\n/).find(p => p.split('\n').includes('Device: '+iface)) || '';
            const kind = /Wi-Fi|AirPort/i.test(port) ? 'wifi' : /ethernet|LAN\b/i.test(port) ? 'ethernet' : 'unknown';
            let bars;
            if (kind === 'wifi') {
                try {
                    const rssi = Number(await exec('/usr/bin/osascript',['-l','JavaScript','-e',
                        'ObjC.import("CoreWLAN"); $.CWWiFiClient.sharedWiFiClient.interfaceWithName("'+iface+'").rssiValue']));
                    if (rssi < 0 && rssi >= -110) bars = Math.min(5, Math.max(0, Math.round((rssi+90)/8)));
                } catch {}
            }
            let ms = null;
            try {
                const response = await exec('/sbin/ping',['-n','-c','1','-W','650',gateway]);
                const value = /time[=<]([\d.]+) ms/.exec(response)?.[1];
                if (!value) throw Error();
                ms = Math.round(Number(value));
            } catch (error) { if (error.code !== 2) throw error; }
            const next = iface+'/'+gateway;
            if (!stopped) onSample({kind,bars,ms,reset:next!==key});
            key = next;
        } catch { if (!stopped) onSample({}); }
    }
    return {tick,stop:()=>{ stopped=true; controller?.abort(); }};
}

function summarize(samples, {kind,bars}) {
    const good = samples.filter(Number.isFinite).sort((a,b)=>a-b);
    const report = {kind, count:samples.length, missed:samples.length-good.length};
    if (kind==='wifi' && Number.isInteger(bars) && bars>=0 && bars<=5) report.bars = bars;
    if (good.length) {
        report.ms = good[Math.floor(good.length/2)];
        report.peak = good.at(-1);
    }
    return report;
}

function createProbe(factory = process.platform==='win32' ? windowsProbe : process.platform==='darwin' ? macProbe : null) {
    let worker, timer, pending, last, updated, current, gen=0;
    const samples = [];
    function stop() {
        gen++;
        clearTimeout(timer);
        const previous = worker;
        worker = pending = last = updated = current = undefined;
        samples.length = 0;
        previous?.stop();
    }
    function read(active) {
        if (!active || !factory) { stop(); return null; }
        const now = Date.now();
        if ((pending && now-pending>8500) || (last && now-last>10000)) stop();
        if (!worker) {
            const epoch = gen;
            worker = factory(row=>{
                if (epoch!==gen) return;
                pending = undefined;
                updated = Date.now();
                if (row.reset || current?.kind!==row.kind) samples.length=0;
                if (!row.kind || !(row.ms===null || (Number.isFinite(row.ms) && row.ms>=0 && row.ms<=3000))) {
                    samples.length=0;
                    current = {kind:'unknown',count:0,missed:0};
                    return;
                }
                samples.push(row.ms);
                if (samples.length>15) samples.shift();
                current = summarize(samples,row);
            },()=>{ if (epoch===gen) stop(); });
        }
        if (!pending && (!last || now-last>=1500)) {
            pending = last = now;
            clearTimeout(timer);
            timer = setTimeout(stop,11000);
            timer.unref();
            worker.tick();
        }
        return updated && now-updated<8500 ? current : null;
    }
    return {read, stop};
}
module.exports = { createProbe, summarize };
