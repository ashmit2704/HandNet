# HandNet

HandNet turns a webcam into a hands-free mouse for Windows. Point with your index finger to move the cursor on your primary display and hold it steady to left-click.

## Requirements

- Windows with a webcam
- Node.js 22 or later
- Microsoft Edge or Google Chrome

## Start HandNet

Double-click `Preview.cmd` or run this from the project folder in Command Prompt or PowerShell.

```bat
.\Preview.cmd
```

Keep the terminal open while using HandNet. The launcher opens a dedicated browser window configured for background tracking. If the window does not open, visit [HandNet on localhost](http://127.0.0.1:43761) in Edge or Chrome.

## Control the cursor

1. Select **Start camera** and allow webcam access. If offline calibration starts, keep your hand out of frame while HandNet captures the background. Then place your raised index fingertip inside the calibration circle and tilt it slightly until calibration completes.
2. Extend your index finger and select **Enable pointer**. The dotted box in the lower-right of the camera view maps to the full primary display. Tracking continues outside the box, and the cursor reaches the bottom of the display before your fingertip reaches the bottom edge of the box.
3. Hold the cursor steady for 1.2 seconds to left-click. The ring around the cursor shows progress. Move away or lower your hand to cancel, and move the cursor after a click to prepare for the next one.
4. Keep HandNet open while you switch apps or minimize its window. Press **Esc** from any app to pause. Select **Enable pointer** to resume or **Stop camera** to turn off the webcam.

## Tracking and privacy

HandNet downloads the MediaPipe Hand Landmarker and runs it in the browser. If MediaPipe is unavailable, HandNet calibrates a built-in offline tracker using your camera. In offline mode, point your index finger up, curl your other fingers, and keep the camera and background steady. Select **Recalibrate** after moving the camera or changing the lighting.

The webcam feed and offline calibration samples stay in the browser and are never saved. HandNet sends pointer commands to its local Windows helper through a server bound to `127.0.0.1`.

## Run the server without opening a browser

```bat
node server.mjs --no-open
```

The default port is `43761`. Set the `HANDNET_PORT` environment variable before starting the server to use a different port. Press **Ctrl+C** in the server terminal to stop it.
