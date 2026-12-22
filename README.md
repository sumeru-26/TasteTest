# TasteTest

A/B test Claude Code skills. Two Claude instances build a site from the same prompt, each with a different set of skills. You compare the results side by side on a local page, pick the one you prefer, and then find out which was which.

## Install

Requires Node 20+ and [Claude Code](https://claude.com/claude-code), logged in.

```sh
git clone https://github.com/sumeru-26/TasteTest && cd TasteTest
npm install   # also builds it
npm link
```

## Use

```sh
# one skill against no skills
tastetest "a landing page for a neighbourhood bakery" --a frontend-design

# two skills against each other, by name or by folder
tastetest "a portfolio for a ceramicist" --a frontend-design --b ./my-skill

# or be asked for the prompt and pick each side's skills from a list
tastetest

# sets of skills
tastetest -f prompt.md --a skill-one,skill-two --b skill-three

tastetest skills          # skills you can use by name
tastetest settings        # set the model, effort, budget and timeout
tastetest list            # past runs
tastetest view [run-id]   # open results, newest run by default
tastetest stop            # stop the results site
```

While the sites are being built, the terminal shows one line per side, A in red and B in blue, with Claude's current thought or action and the tokens it has written so far. This can hint at which site is which. Colours are left out when the output is piped or `NO_COLOR` is set.

When both sites are built, run `tastetest view` to compare them. The results site runs in the background, so you get your terminal back. It stays up until you run `tastetest stop`.

In the skill lists, Enter checks or unchecks a skill, **Specify path** adds one from a folder, and **Done** moves on. A side with nothing checked runs without skills.

`tastetest settings` saves your defaults to `~/.tastetest/settings.json`. Flags such as `--model` override them for one run; use `--budget none` or `--timeout none` to lift a saved limit.

Run `tastetest --help` for the model, effort, budget and timeout options.

## How it works

- **Same conditions.** Both sides run `claude -p` at the same time with the same prompt and flags. Your personal settings, plugins, skills and MCP servers are left out. So are `CLAUDE.md` files. A few of Claude Code's built-in skills can't be turned off, but they are the same on both sides. Because `~/.claude/settings.json` is ignored, set a custom API key or model through environment variables or `--model`.
- **Blind by default.** Left and right are shuffled, and skills, time and cost stay hidden until you vote or reveal. Use `--no-blind` to skip this.
- **No shell by default.** Claude can only read and write files and use skills. If a skill needs to run scripts, add `--allow-bash`; those commands run unsandboxed on your machine.
- **Skills aren't forced.** Claude decides whether to use a skill, as it does normally. The results page tells you if a side never opened its skill, in which case the comparison says little about it. Add `--force-skills` to tell each side to open its skills first. This tests how good a skill is rather than whether Claude picks it, but the two prompts then differ by that instruction.
- **Saved runs.** Sites and transcripts are kept in `~/.tastetest/runs`. Set `TASTETEST_HOME` to move them.

Each comparison runs two full Claude sessions against your plan or API key. One run is one sample, so repeat a prompt before drawing conclusions about a skill.

## Develop

The code is TypeScript in `src/`, compiled to `dist/`. The results page's script is in `src/web/`. There are no runtime dependencies.

```sh
npm run build       # needed after each change, since the command runs from dist/
npm run typecheck
npm test            # builds and type-checks first; needs Node 22.18+
```
