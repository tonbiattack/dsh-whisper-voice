# Contributing

Thanks for considering a contribution!

## Development

Requirements: Node.js 24.9+ and DeepSeek Harness 0.2.2-rc.5+.

```sh
npm install
npm test
```

The plugin is a single host module (`index.js`) plus a DSH bundle patch
(`cordis.patch.yml`). Keep changes focused and preserve the stock DSH
voice-input UI.

## Reporting issues

Please include:

- DSH version (`dsh --version`)
- OS and CPU
- whisper.cpp version and model file
- the relevant `speech-to-text-whisper` config (redact local paths if needed)
- logs or error messages

## Pull requests

- Run `npm test` before opening a PR.
- Update `README.md` and `CHANGELOG.md` when behavior or configuration changes.
- Do not commit model files or whisper.cpp binaries.
