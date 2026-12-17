export class DeliveryQueue {
  private readonly pending = new Map<string, (() => Promise<void>)[]>();
  private readonly active = new Set<string>();

  constructor(private readonly capacity: () => number) {}

  add(destination: string, send: () => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const tasks = this.pending.get(destination) ?? [];
      tasks.push(() => send().then(resolve, reject));
      this.pending.set(destination, tasks);
    });
  }

  pump(): void {
    for (const [destination, tasks] of this.pending) {
      if (this.active.size >= this.capacity()) break;
      if (this.active.has(destination) || tasks.length === 0) continue;
      const send = tasks.shift()!;
      this.active.add(destination);
      void send().finally(() => {
        this.active.delete(destination);
        if (tasks.length === 0) this.pending.delete(destination);
        this.pump();
      });
    }
  }
}
