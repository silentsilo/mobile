#!/usr/bin/env bash
# Runs the iOS end-to-end tests on a simulator, on the Mac:
#   e2e-ios/run.sh path/to/SilentSilo.app
# The app is the e2e build for the simulator:
#   npx tauri ios build --debug --target aarch64-sim --features e2e
# Storage is the MinIO the Android tests use, on 127.0.0.1:9200 of this Mac
# (from Windows: ssh -N -R 9200:127.0.0.1:9200 mac).
set -euo pipefail
app=${1:?path to the e2e build .app}
app=$(cd "$(dirname "$app")" && pwd)/$(basename "$app")
here=$(cd "$(dirname "$0")" && pwd)
# Each phone its own simulator, wiped first: the first makes the silo, the
# second joins it. They share the recovery code through $shared.
phones=("${SILENTSILO_E2E_SIMULATOR:-iPhone 17}" "${SILENTSILO_E2E_SIMULATOR_2:-iPhone 17 Pro}")
tests=(FirstPhoneTests SecondPhoneTests)
prefix="silentsilo-ios-$(date +%s)"
shared=$(mktemp -d "/tmp/$prefix.XXXX")
cd "$here"
xcodegen --quiet
failed=0
# The Swift that needs no phone first: fast, and nothing to install.
first=${phones[0]}
first_udid=$(xcrun simctl list devices available | grep -m1 "    $first (" | grep -oE '[0-9A-F-]{36}')
echo "== SilentSiloLogicTests on $first"
xcodebuild test -project SilentSiloE2E.xcodeproj -scheme SilentSiloLogicTests -destination "id=$first_udid" \
  > /tmp/ios-logic.log 2>&1 || failed=1
grep -E "Executed|error:|\*\* TEST" /tmp/ios-logic.log | tail -3 || true
for i in 0 1; do
  device=${phones[$i]}
  udid=$(xcrun simctl list devices available | grep -m1 "    $device (" | grep -oE '[0-9A-F-]{36}')
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b > /dev/null
  # Typed values as typed: no autocorrection, capitals or predictions.
  for key in KeyboardAutocorrection KeyboardAutocapitalization KeyboardPrediction KeyboardCheckSpelling; do
    xcrun simctl spawn "$udid" defaults write com.apple.Preferences "$key" -bool NO
  done
  # Face ID enrolled, then every prompt answered with a match.
  xcrun simctl spawn "$udid" notifyutil -s com.apple.BiometricKit.enrollmentChanged 1
  xcrun simctl spawn "$udid" notifyutil -p com.apple.BiometricKit.enrollmentChanged
  xcrun simctl uninstall "$udid" com.silentsilo.mobile 2>/dev/null || true
  xcrun simctl install "$udid" "$app"
  ( while true; do xcrun simctl spawn "$udid" notifyutil -p com.apple.BiometricKit_Sim.pearl.match > /dev/null 2>&1; sleep 2; done ) &
  matcher=$!
  echo "== ${tests[$i]} on $device"
  TEST_RUNNER_SILENTSILO_E2E_PREFIX="$prefix" TEST_RUNNER_SILENTSILO_E2E_SHARED="$shared" \
    xcodebuild test -project SilentSiloE2E.xcodeproj -scheme SilentSiloUITests -destination "id=$udid" \
    -only-testing "SilentSiloUITests/${tests[$i]}" -resultBundlePath "/tmp/$prefix-$i.xcresult" \
    > "/tmp/ios-test-$i.log" 2>&1 || failed=1
  kill $matcher 2>/dev/null
  grep -E "Test Case|error:|\*\* TEST" "/tmp/ios-test-$i.log" || true
  [ $failed = 0 ] || break
done
echo "results in /tmp/$prefix-*.xcresult"
exit $failed
