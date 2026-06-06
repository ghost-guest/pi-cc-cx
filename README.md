# pi-cc-cx

Cross-platform patcher for pi that adds model-level provider adaptation for `models.json` entries.

It keeps `/model` names unchanged, then automatically adapts user-defined `models.json` models as Claude-like or Codex-like where classification is safe.

## What it does

`pi-cc-cx` patches an installed `@earendil-works/pi-coding-agent` package in-place:

- adds `registerModelAdapter()` support to the bundled `@earendil-works/pi-ai`
- adds a `streamSimple()` model-adapter hook
- marks model source as `builtin`, `models.json`, or `extension`
- installs global pi extensions:
  - `~/.pi/agent/extensions/pi-cc-cx.ts`
  - `~/.pi/agent/extensions/pi-cc-cx-command.ts`

The adapter only targets `models.json` models. Unknown models fall back to pi's original provider logic.

## Install

Copy files into your pi agent bin directory.

### macOS / Linux

```bash
mkdir -p ~/.pi/agent/bin
cp pi-cc-cx.mjs pi-cc-cx ~/.pi/agent/bin/
chmod +x ~/.pi/agent/bin/pi-cc-cx.mjs ~/.pi/agent/bin/pi-cc-cx
```

Add to PATH if needed:

```bash
export PATH="$HOME/.pi/agent/bin:$PATH"
```

### Windows

Copy:

```text
pi-cc-cx.mjs
pi-cc-cx.cmd
```

into:

```text
%USERPROFILE%\.pi\agent\bin
```

Add this directory to PATH:

```text
%USERPROFILE%\.pi\agent\bin
```

Or run directly:

```cmd
node "%USERPROFILE%\.pi\agent\bin\pi-cc-cx.mjs"
```

## Usage

After installing or updating pi:

```bash
pi-cc-cx
pi
```

After future pi updates:

```bash
pi update
pi-cc-cx
pi
```

Inside pi, after the patch has been applied at least once:

```text
/pi-cc-cx
```

## Manual package root override

If the script cannot find your pi installation, set `PI_CC_CX_PI_ROOT` to the `@earendil-works/pi-coding-agent` package root.

macOS / Linux:

```bash
PI_CC_CX_PI_ROOT=/path/to/node_modules/@earendil-works/pi-coding-agent pi-cc-cx
```

Windows CMD:

```cmd
set PI_CC_CX_PI_ROOT=C:\path\to\node_modules\@earendil-works\pi-coding-agent
pi-cc-cx
```

PowerShell:

```powershell
$env:PI_CC_CX_PI_ROOT="C:\path\to\node_modules\@earendil-works\pi-coding-agent"
pi-cc-cx
```

## Classification rules

Claude-like:

- `api === "anthropic-messages"`
- model/provider/name contains `claude`, `sonnet`, `opus`, or `haiku`

Codex-like:

- `api === "openai-responses"`, `azure-openai-responses`, or `openai-codex-responses`
- model/provider/name contains `codex`, `gpt`, `o1`, `o3`, `o4`, or `o5`

Unknown:

- original provider behavior is preserved

## Safety

This is an in-place patcher. It creates backups under:

```text
<pi package root>/.pi-cc-cx-backup
```

It is idempotent and can be run repeatedly.

## Requirements

- Node.js available on PATH
- pi installed via npm-compatible package layout
- write permission to the installed pi package
