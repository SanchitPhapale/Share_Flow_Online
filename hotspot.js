'use strict';
// Starts/stops the Windows Mobile Hotspot through the built-in WinRT tethering API (no admin rights, no extra software).
// It uses the hotspot name and password already set in Windows; ShareFlow never changes them.
const { execFile } = require('child_process');
const PS = String.raw`$ErrorActionPreference='Stop'
try{
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$t=[System.WindowsRuntimeSystemExtensions].GetMethods()|?{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`1' + String.raw`'}|select -First 1
function Await($o,$r){$x=$t.MakeGenericMethod($r).Invoke($null,@($o));$x.Wait(-1)|Out-Null;$x.Result}
[void][Windows.Networking.Connectivity.NetworkInformation,Windows.Networking.Connectivity,ContentType=WindowsRuntime]
[void][Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
[void][Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult,Windows.Networking.NetworkOperators,ContentType=WindowsRuntime]
$R=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringOperationResult]
$p=[Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
if(-not $p){throw 'NOPROFILE'}
$m=[Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($p)
$was=$m.TetheringOperationalState.ToString()
if($env:SF_HS -eq 'stop'){if($was -eq 'On'){[void](Await ($m.StopTetheringAsync()) $R)}}
elseif($env:SF_HS -eq 'start' -and $was -ne 'On'){$r=Await ($m.StartTetheringAsync()) $R;if($r.Status.ToString() -ne 'Success'){throw $r.Status.ToString()}}
$c=$m.GetCurrentAccessPointConfiguration()
@{ok=$true;was=$was;ssid=$c.Ssid;pass=$c.Passphrase;clients=[int]$m.ClientCount}|ConvertTo-Json -Compress
}catch{@{ok=$false;error=$_.Exception.Message}|ConvertTo-Json -Compress}`;
exports.run = action => new Promise(done => {
  if (process.platform !== 'win32') return done({ ok: false, error: 'Automatic hotspot works on Windows only.' });
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')],
    { env: { ...process.env, SF_HS: action }, timeout: 45000, windowsHide: true }, (err, out) => {
      try {
        const r = JSON.parse(String(out).trim().split(/\r?\n/).pop());
        if (!r.ok) r.error = r.error === 'NOPROFILE' ? 'Connect the PC to Wi-Fi or Ethernet first. Windows needs a connection to share.' : `Windows could not turn on the hotspot (${r.error}). Turn on Mobile Hotspot in Windows Settings instead.`;
        done(r);
      }
      catch { done({ ok: false, error: 'Windows could not turn on the hotspot. Turn on Mobile Hotspot in Windows Settings instead.' }); }
    });
});
