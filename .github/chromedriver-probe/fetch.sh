#!/usr/bin/env bash
# Downloads Chrome for Testing 159.0.8147.0 and the named ChromeDriver (control, cl8756131-ps2 or
# cl8756753-ps3), exports CHROME and CHROMEDRIVER, and records versions and checksums.
set -euo pipefail
label="$1"
dir="$RUNNER_TEMP/browsers"
mkdir -p "$dir"
cd "$dir"
curl -fsSL -o chrome.zip "$CFT/chrome-linux64.zip"
case "$label" in
  control) url="$CFT/chromedriver-linux64.zip" ;;
  cl8756131-ps2|cl8756753-ps3) url="$BUILDS/$label/chromedriver-linux64-$label.zip" ;;
  *) echo "unknown driver $label" >&2; exit 1 ;;
esac
curl -fsSL -o driver.zip "$url"
unzip -q chrome.zip
unzip -q driver.zip
{
  echo "== $label"
  echo "driver url: $url"
  sha256sum chrome.zip driver.zip
  ./chromedriver-linux64/chromedriver --version
  ./chrome-linux64/chrome --version
  uname -a
  node --version
} | tee "$GITHUB_WORKSPACE/versions-$label.txt"
echo "CHROME=$dir/chrome-linux64/chrome" >> "$GITHUB_ENV"
echo "CHROMEDRIVER=$dir/chromedriver-linux64/chromedriver" >> "$GITHUB_ENV"
