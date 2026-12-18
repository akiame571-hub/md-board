import type { Paste } from './api'

type Fork = Pick<Paste, 'title' | 'model_tag' | 'content'>

export function forkState({ title, model_tag, content }: Fork) {
  return { fork: { title, model_tag, content } }
}

export function readFork(state: unknown): Fork | undefined {
  const fork = (state as { fork?: Partial<Fork> } | null)?.fork
  if (typeof fork?.title === 'string' && typeof fork.model_tag === 'string' && typeof fork.content === 'string') {
    return { title: fork.title, model_tag: fork.model_tag, content: fork.content }
  }
}
