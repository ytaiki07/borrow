import type { StoredObject } from '../../src/core/objects.ts'

export interface ClientSocket {
  send(data: string): void
  close(): void
  onMessage(listener: (data: string) => void): void
}

export interface Target {
  request(path: string, init?: RequestInit): Promise<Response>
  socket(path: string, headers: Record<string, string>): Promise<{ status: number; socket?: ClientSocket }>
  stored(repo: string, hash: string): Promise<StoredObject | null>
}
