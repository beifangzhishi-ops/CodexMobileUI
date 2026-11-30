import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = path => readFileSync(new URL('../android/app/src/main/' + path, import.meta.url), 'utf8');

test('generated Android splash resources match the tracked dark splash configuration', () => {
  assert.match(read('res/values/colors.xml'), /name="splashscreen_background">#000000</);
  const styles=read('res/values/styles.xml');
  assert.match(styles,/name="Theme\.App\.SplashScreen" parent="Theme\.SplashScreen"/);
  assert.match(styles,/name="windowSplashScreenBackground">@color\/splashscreen_background/);
});

test('generated Android manifest and notification listener enforce TLS', () => {
  assert.match(read('AndroidManifest.xml'),/android:usesCleartextTraffic="false"/);
  const text=read('java/dev/codexmobileui/app/NotificationListenerService.kt');
  assert.match(text,/wss:\/\//);
  assert.match(text,/replaceFirst\("wss:", "https:"\)/);
  assert.doesNotMatch(text,/"ws:\/\//);
  assert.doesNotMatch(text,/"http:\/\//);
});
