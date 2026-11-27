# Night Shift

A personal coding agent that sleeps on a [Fly.io Sprite](https://sprites.dev), wakes when you label a
GitHub issue, and asks you before it merges.

Work in progress, built for Fly.io's Hacksgiving 2026.

## How it works

1. You label an issue. GitHub's signed webhook wakes the Sprite.
2. Night Shift takes a checkpoint, has a coding agent make the change, and runs the tests.
3. A failed attempt is undone by restoring the checkpoint. What it learned survives in the issue thread.
4. A model of another family reads the diff and lists problems. It never approves.
5. Night Shift opens a pull request and asks you once. Your yes merges it.

Keys stay in Sprites connectors, so nothing on the Sprite can leak them.

## License

MIT
