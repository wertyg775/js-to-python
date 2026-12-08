// Open this file in VS Code and run "TS/JS Python Lens: Open Python View Beside" (Ctrl+Alt+P / Cmd+Alt+P)

import { EventEmitter } from "node:events";

export interface Task {
  id: number;
  title: string;
  done?: boolean;
  tags: string[];
}

export type FilterMode = "all" | "open" | "done";

export class TaskBoard extends EventEmitter {
  private tasks: Task[] = [];

  constructor(public readonly name: string) {
    super();
  }

  add(title: string, ...tags: string[]): Task {
    const task: Task = {
      id: this.tasks.length + 1,
      title: title.trim(),
      done: false,
      tags,
    };
    this.tasks.push(task);
    this.emit("added", task);
    return task;
  }

  list(mode: FilterMode = "all"): Task[] {
    switch (mode) {
      case "open":
        return this.tasks.filter((t) => !t.done);
      case "done":
        return this.tasks.filter((t) => Boolean(t.done));
      default:
        return [...this.tasks];
    }
  }

  summary(): string {
    const titles = this.tasks.map((t) => t.title);
    return `${this.name}: ${titles.length} tasks (${titles.join(", ")})`;
  }
}
