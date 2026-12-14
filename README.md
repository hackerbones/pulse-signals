# Pulse Signals

Live crypto signal tracker: velocity, acceleration, order flow, EMA trend and RSI on Binance's public trade feed, BUY/SELL calls at any expiry you choose (5s, 10s, 1m, 5m or custom), a UTC-offset clock, and a scoreboard that measures the real win rate against break-even.

Strength is how strongly the indicators agree. It is not a promised win rate. Test on a demo account and trust only the scoreboard.

## Downloads

Every push to `main` builds the apps automatically (Actions tab, about 5–10 minutes). When it finishes, open **Releases → latest**:

- **Android:** `Pulse-Signals.apk`. Open it on your phone and allow "Install unknown apps" for your browser when asked.
- **Windows:** `Pulse-Signals.exe`. Portable, nothing to install. If SmartScreen warns you, choose "More info → Run anyway" (the app isn't code-signed).
- **Web app (any PC or phone):** `https://hackerbones.github.io/pulse-signals/`. In Chrome, choose "Install app" (PC) or "Add to Home screen" (phone).
  If the web job fails the first time: Settings → Pages → Source → **GitHub Actions**, then re-run the workflow.

## Notes

- Use the non-OTC crypto assets on Pocket Option (for example "Bitcoin", not "Bitcoin OTC"). OTC prices are set by the broker and won't match this feed.
- Keep the app open on screen while it's signalling. Android pauses apps in the background.
- Stats, settings and the practice bankroll are saved on each device separately.

## Run locally

```
npm install
npm start            # Windows/desktop window
npm run build:win    # builds dist/Pulse-Signals.exe (on Windows)
```

The whole app is `www/index.html`. Edit that one file and push.
