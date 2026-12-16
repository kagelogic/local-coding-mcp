import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

export function registerTodoTool(server: McpServer): void {
  let todos: TodoItem[] = [];

  server.registerTool(
    "todo_manage",
    {
      title: "Session Todo Tracker",
      description:
        "Store and read a task plan (working memory) for the duration of a coding session.",
      inputSchema: {
        action: z.enum(["read", "replace"]).describe("read to get the list, replace to update it"),
        items: z
          .array(
            z.object({
              id: z.string().min(1),
              content: z.string().min(1),
              status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
            }),
          )
          .optional()
          .describe("Complete todo list for action=replace"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ action, items }) => {
      if (action === "replace") {
        if (!items) {
          return {
            isError: true,
            content: [{ type: "text", text: "Error: items is required for action=replace." }],
          };
        }
        todos = items.map((item) => ({ ...item }));
      }

      if (todos.length === 0) {
        return { content: [{ type: "text", text: "(todo list is empty)" }] };
      }

      const rendered = todos.map((t) => `[${t.status}] (${t.id}) ${t.content}`).join("\n");
      return { content: [{ type: "text", text: rendered }] };
    },
  );
}
