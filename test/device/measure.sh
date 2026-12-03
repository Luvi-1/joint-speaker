#!/bin/bash
# Builds the iPhone app, puts it on a connected iPhone, and measures a real
# party from outside (see session.mjs). The Mac is only the measuring
# instrument here: at a party there is no Mac.
#
#   test/device/measure.sh            build, install, measure without a microphone
#   test/device/measure.sh --mic      also listen with this Mac's microphone
#   test/device/measure.sh --mic 60   ...and wait up to 60 minutes for the party
#
# With --mic the Mac records the room for a few seconds at a time, only while
# it measures, and deletes each recording as soon as it has been read.
# The result is written to test/device/session.log.

set -u
cd "$(dirname "$0")/../.." || exit 1
OUT="$PWD/build/device"
LOG="$PWD/test/device/session.log"
MIC=""
MINUTES=40
for arg in "$@"; do
  case "$arg" in
    --mic) MIC=1 ;;
    *) MINUTES="$arg" ;;
  esac
done
mkdir -p "$OUT"

echo "Building the app..."
if ! xcodebuild -project ios/JointSpeaker.xcodeproj -scheme JointSpeaker -configuration Debug \
  -destination 'generic/platform=iOS' -derivedDataPath "$OUT/dd" -allowProvisioningUpdates build \
  > "$OUT/build.txt" 2>&1; then
  echo "The build failed. See $OUT/build.txt"
  exit 1
fi
APP="$OUT/dd/Build/Products/Debug-iphoneos/JointSpeaker.app"
BUNDLE=$(/usr/libexec/PlistBuddy -c "Print CFBundleIdentifier" "$APP/Info.plist")

MIC_FLAG=""
if [ -n "$MIC" ]; then
  swiftc -O test/device/mic-record.swift -o "$OUT/mic-record" || exit 1
  MIC_FLAG="--mic=$OUT/mic-record"
fi

echo "Waiting for an iPhone: unlock it and connect it with a cable..."
DEVICE="${DEVICE:-}"
while [ -z "$DEVICE" ]; do
  READY=$(xcrun devicectl list devices 2>/dev/null | grep -E "[[:space:]](available \(paired\)|connected)[[:space:]]")
  COUNT=$(printf '%s' "$READY" | grep -c .)
  if [ "$COUNT" -gt 1 ]; then
    echo "More than one device is connected. Run this again with the one to use, for example:"
    echo "  DEVICE=<identifier> test/device/measure.sh $*"
    echo "$READY"
    exit 1
  fi
  DEVICE=$(printf '%s' "$READY" | grep -oE "[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}" | head -1)
  [ -z "$DEVICE" ] && sleep 5
done
# The app's own server answers under the iPhone's name: over the cable, and on Wi-Fi.
CABLE_NAME=$(xcrun devicectl list devices 2>/dev/null | grep "$DEVICE" | grep -oE "[^[:space:]]+\.coredevice\.local" | head -1)
if [ -n "$CABLE_NAME" ] && [ -z "${PHONE_HOSTS:-}" ]; then
  export PHONE_HOSTS="${CABLE_NAME%.coredevice.local}.local,$CABLE_NAME"
fi
TRIES=0
until xcrun devicectl device install app --device "$DEVICE" "$APP" > "$OUT/install.txt" 2>&1; do
  TRIES=$((TRIES + 1))
  if [ "$TRIES" -ge 24 ]; then
    echo "The app could not be installed. See $OUT/install.txt"
    exit 1
  fi
  echo "The install did not go through (is the iPhone unlocked?). Trying again..."
  sleep 5
done
if ! xcrun devicectl device process launch --device "$DEVICE" --terminate-existing "$BUNDLE" > "$OUT/launch.txt" 2>&1; then
  echo "The app is installed but did not open by itself (see $OUT/launch.txt). Open Joint Speaker on the iPhone."
else
  echo "The app is on the iPhone and open."
fi
echo
echo "Now, on the phones:"
echo "  1. Host iPhone: Start a party. Second phone: scan the code, Join, volume up, next to the host."
echo "  2. Host iPhone: Stream > Start streaming > Start Broadcast. Allow the microphone."
echo "  3. Play a song in Spotify and leave both phones next to this Mac for about 5 minutes."
echo
echo "Measuring. Follow along with:  tail -f \"$LOG\""
: > "$LOG"
node test/device/session.mjs "$LOG" "$MINUTES" ${MIC_FLAG:+"$MIC_FLAG"}
echo "Done. The result is in $LOG"
