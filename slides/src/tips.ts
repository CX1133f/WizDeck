// SPDX-License-Identifier: MIT
// Copyright (c) 2026 The Bento authors
// Copyright (c) 2026 WizDeck authors. MIT.
// The line-tip catalogue moved to the kernel (kernel/src/tips.ts) with the
// diagram-engine lift so wizdeck/spaces diagram connectors share it. Re-exported
// here so every existing `./tips` / `../tips` import — and the rendered tips —
// are unchanged.
export * from '../../kernel/src/tips.ts'
