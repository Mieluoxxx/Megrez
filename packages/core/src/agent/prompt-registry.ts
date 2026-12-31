import type { Context } from "cordis";
import type { MegrezBotEngine } from "../config.js";

export interface AgentPrompt {
  id: string;
  order: number;
  content?: string;
  render?: (sessionId: string) => string | null | undefined | Promise<string | null | undefined>;
  engine?: MegrezBotEngine;
}

export class PromptRegistry {
  private readonly sections = new Map<string, AgentPrompt>();

  add(section: AgentPrompt, scope: Context) {
    if (this.sections.has(section.id)) throw new Error(`Duplicate prompt: ${section.id}`);
    this.sections.set(section.id, section);
    scope.effect(() => () => { this.sections.delete(section.id); });
  }

  list(engine: MegrezBotEngine) {
    return [...this.sections.values()]
      .filter((section) => !section.engine || section.engine === engine)
      .sort((a, b) => a.order - b.order);
  }

  async render(engine: MegrezBotEngine, sessionId: string) {
    const sections = this.list(engine).filter((section) => section.render);
    return Promise.all(sections.map(async (section) => ({
      id: section.id, order: section.order, content: await section.render!(sessionId),
    })));
  }
}
