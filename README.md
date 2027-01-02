<picture>
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/visuals/banner-phone-dark-still.webp">
  <source media="(prefers-reduced-motion: reduce) and (max-width: 600px)" srcset="docs/visuals/banner-phone-light-still.webp">
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/visuals/banner-dark-still.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/visuals/banner-light-still.webp">
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/visuals/banner-phone-dark.webp">
  <source media="(max-width: 600px)" srcset="docs/visuals/banner-phone-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/banner-dark.webp">
  <img alt="pi-glm-enhance by KyaniteLabs. Turns rough Pi drafts into clear prompts. Animation: you type /enhance and a rough draft. An arrow carries it into a blue crystal, which also takes in your project and your chat. A structured prompt then appears in the editor for you to review, edit and send." src="docs/visuals/banner-light.webp">
</picture>

# pi-glm-enhance

Type `/enhance` and a rough draft in [Pi](https://pi.dev). The extension reads your project, rewrites the draft as a clear prompt, and puts it in the editor. You check it, edit it, and send it.

```sh
pi install npm:pi-glm-enhance
```

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/visuals/figure-phone-dark.webp">
  <source media="(max-width: 600px)" srcset="docs/visuals/figure-phone-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="docs/visuals/figure-dark.webp">
  <img alt="You type: /enhance rename fetchUser to loadUser everywhere. The prompt in the editor keeps that request, names the four files that use fetchUser, says to leave the similar fetchUserAgent alone, and says which checks mean the work is done." src="docs/visuals/figure-light.webp">
</picture>

*From a real rewrite by GLM 5.3. We cut it where you see “…” and added the colours and layout.*

## Commands

| Command | What it does |
|---|---|
| `/enhance <draft>` | Rewrites the draft and puts the prompt in the editor |
| `/enhanced <draft>` | Rewrites the draft and sends it straight away |
| `/enhance` | Cancels a running rewrite, or loads a finished one that is waiting |

If the draft can mean two different things, you may get a short question first, two at most.

## Good to know

- **There is no undo.** After a successful rewrite, the prompt replaces your draft. If the rewrite fails or you leave its question unanswered, you get the draft back. If you cancel, you don't.
- **Your chat is sent to the model that writes the prompt.** It comes with the draft and some Git facts: branch, changed files and the last five commits. By default it is the model you already use in Pi. See [How a rewrite runs](#how-a-rewrite-runs) for when it gets the whole chat.
- **It cannot change your files.** In a chat it opens no files. As a separate process it has only the tools `read`, `grep`, `find` and `ls`.
- **Other packages also use the name `/enhance`.** We know of three. If you have one of them installed, the commands can clash.

## How a rewrite runs

| When | What happens | Model and thinking level |
|---|---|---|
| In a chat with a recent reply | Pi's last request is sent again, with the rules and your draft added at the end | The same as your chat |
| In a new or resumed session, after `/model`, after compaction, or when the cache has probably expired | A separate Pi process gets up to the last 120,000 characters of the chat as text | Your current model, at `low` |

- **The first way uses the prompt cache.** The request starts exactly like your chat, so the provider can charge its lower cache price for that part. In our runs on GLM 5.3, about 92% of the input came from the cache.
- **The second way can look things up in your project.** For a longer chat, it also gets a temporary file with all of it, which is deleted afterwards. Extensions stay off in this process, unless one of them supplies your model.
- **If the first way gives no prompt, the second one runs.**
- **Setting either variable below to another model or any thinking level turns the first way off**, because a different model or level misses the cache.

## Models

The current Pi model writes the prompt. The rewriting rules in [`glm-rules.md`](./glm-rules.md) are written for GLM 5.3. Other models work too, and you will see a one-line note that the rules were not written for them.

| Variable | Default | Use |
|---|---|---|
| `PI_ENHANCE_MODEL` | your current model | Another model for the rewrite, as `provider/model` |
| `PI_ENHANCE_THINKING` | see above | Its thinking level. Higher is slower |

## Status

We maintain this for our own use. Issues are welcome, and we answer when we can.

It was tested with Pi 1.5.2, 1.11.0 and 1.12.0 on macOS, including the standalone 1.12.0 binary. To run the tests: `npm test`. They use a fake model, so they need no account.

[MIT](./LICENSE) © Kyanite Labs. Not affiliated with Z.ai, the maker of GLM, or with Pi.
