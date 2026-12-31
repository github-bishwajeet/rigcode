// Where this Mac is, for the News page's Events tab. Chromium's own location lookup in Electron
// goes through Google's service and needs a key Rig doesn't have, so it never answers; macOS's
// Location Services does. Started by Rig's desktop app (apps/desktop/src/location.ts), so macOS
// asks the user about Rig, the app that started it.
//
// Prints one JSON line and exits:
//   {"lat":Double,"lon":Double,"accuracy":Double}
//   {"error":"denied"|"off"|"unavailable"|"timeout","message":String}
import CoreLocation
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func finish(_ obj: [String: Any]) -> Never {
  if let data = try? JSONSerialization.data(withJSONObject: obj),
    let line = String(data: data, encoding: .utf8)
  {
    print(line)
  }
  exit(0)
}

final class Finder: NSObject, CLLocationManagerDelegate {
  let manager = CLLocationManager()

  func start() {
    guard CLLocationManager.locationServicesEnabled() else {
      finish(["error": "off", "message": "Location Services is off on this Mac."])
    }
    manager.delegate = self
    // A city block is plenty to find events nearby, and it comes back quicker.
    manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    check(manager.authorizationStatus)
  }

  func check(_ status: CLAuthorizationStatus) {
    switch status {
    case .notDetermined:
      manager.requestWhenInUseAuthorization()
    case .denied, .restricted:
      finish(["error": "denied", "message": "Location access is off for Rig."])
    default:
      manager.requestLocation()
    }
  }

  func locationManagerDidChangeAuthorization(_ m: CLLocationManager) {
    if m.authorizationStatus != .notDetermined { check(m.authorizationStatus) }
  }

  func locationManager(_ m: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard let l = locations.last else { return }
    finish([
      "lat": l.coordinate.latitude, "lon": l.coordinate.longitude,
      "accuracy": l.horizontalAccuracy,
    ])
  }

  func locationManager(_ m: CLLocationManager, didFailWithError error: Error) {
    let code = (error as? CLError)?.code
    // Not known yet: Location Services keeps trying and calls back again.
    if code == .locationUnknown { return }
    if code == .denied {
      finish(["error": "denied", "message": "Location access is off for Rig."])
    }
    finish(["error": "unavailable", "message": error.localizedDescription])
  }
}

let finder = Finder()
finder.start()
// The first ask waits for the user to answer macOS's question, so give it time.
DispatchQueue.main.asyncAfter(deadline: .now() + 60) {
  finish(["error": "timeout", "message": "This Mac didn't say where it is in time."])
}
RunLoop.main.run()
