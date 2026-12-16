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
        "Menyimpan dan membaca daftar rencana tugas (working memory) selama sesi coding berlangsung.",
      inputSchema: {
        action: z.enum(["read", "replace"]).describe("read untuk membaca, replace untuk memperbarui daftar"),
        items: z
          .array(
            z.object({
              id: z.string().min(1),
              content: z.string().min(1),
              status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
            })
          )
          .optional()
          .describe("Daftar todo lengkap saat action=replace"),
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
            content: [{ type: "text", text: "Error: items wajib diisi saat action=replace." }],
          };
        }
        todos = items.map((item) => ({ ...item }));
      }

      if (todos.length === 0) {
        return { content: [{ type: "text", text: "(daftar todo kosong)" }] };
      }

      const rendered = todos.map((t) => `[${t.status}] (${t.id}) ${t.content}`).join("\n");
      return { content: [{ type: "text", text: rendered }] };
    }
  );
}
