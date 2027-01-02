# Changelog

## [0.2.0]

- In a chat, a rewrite now repeats Pi's last request and adds the rules and your draft at the end, so it uses the prompt cache. It no longer starts a separate process there, and it opens no files.
- A separate process still does the rewrite in a new session, after a model change, and when the cache has probably expired.

## [0.1.1]

- Shorter README. The extension is unchanged.

## [0.1.0]

- First version: `/enhance` and `/enhanced`.
