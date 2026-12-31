# Where this PC is, for the News page's Events tab. Chromium's own location lookup in Electron
# goes through Google's service and needs a key Rig doesn't have, so it never answers; Windows'
# location service does. Started by Rig's desktop app (apps/desktop/src/location.ts).
#
# Prints one JSON line and exits:
#   {"lat":Double,"lon":Double,"accuracy":Double}
#   {"error":"denied"|"unavailable"|"timeout","message":String}
$ErrorActionPreference = "Stop"

function Finish($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  exit 0
}

try {
  Add-Type -AssemblyName System.Device
  $watcher = New-Object System.Device.Location.GeoCoordinateWatcher([System.Device.Location.GeoPositionAccuracy]::Default)
  [void]$watcher.TryStart($false, [TimeSpan]::FromSeconds(5))
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    if ($watcher.Permission -eq [System.Device.Location.GeoPositionPermission]::Denied) {
      Finish @{ error = "denied"; message = "Location access is off for desktop apps." }
    }
    $c = $watcher.Position.Location
    if ($c -and -not $c.IsUnknown) {
      Finish @{ lat = $c.Latitude; lon = $c.Longitude; accuracy = $c.HorizontalAccuracy }
    }
    if ($watcher.Status -eq [System.Device.Location.GeoPositionStatus]::Disabled) {
      Finish @{ error = "unavailable"; message = "Location is turned off on this PC." }
    }
    Start-Sleep -Milliseconds 250
  }
  Finish @{ error = "timeout"; message = "This PC didn't say where it is in time." }
} catch {
  Finish @{ error = "unavailable"; message = $_.Exception.Message }
}
