/**
 * Notes Manager — MCP Server
 * Tools: create_note, read_note, list_notes, search_notes
 *
 * Run in dev:  npm run dev
 * Build:       npm run build
 * Production:  npm start
 */

// ─────────────────────────────────────────────
// 1. IMPORTS
// ─────────────────────────────────────────────

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import * as fs from "fs/promises";
import * as path from "path";

// ─────────────────────────────────────────────
// 2. CONFIGURATION
// ─────────────────────────────────────────────

// Where notes are stored. Override with env var in production:
//   NOTES_DIR=/data/notes node dist/index.js
const NOTES_DIR = process.env.NOTES_DIR ?? "./notes";

// Ensure the notes directory exists before we do anything else.
// { recursive: true } means: create parent folders too, and
// don't throw if the folder already exists.
await fs.mkdir(NOTES_DIR, { recursive: true });

// ─────────────────────────────────────────────
// 3. SERVER INSTANCE
// ─────────────────────────────────────────────

const server = new Server(
  {
    // This name and version appear in Claude Desktop's
    // connected-servers panel so users know what's running.
    name: "notes-manager",
    version: "1.0.0",
  },
  {
    // Declare what this server supports.
    // We only expose tools — add resources:{} or prompts:{}
    // here later if you want those primitives too.
    capabilities: {
      tools: {},
    },
  }
);

// ─────────────────────────────────────────────
// 4. HELPER FUNCTIONS
// ─────────────────────────────────────────────

/**
 * Converts a note title into a safe filename.
 * "My Note! #1" → "My_Note__1.json"
 *
 * Removes characters that are illegal in filenames and
 * prevents path-traversal attacks (e.g. "../../../etc/passwd").
 */
function titleToFilename(title: string): string {
  return title.replace(/[^a-z0-9\-_ ]/gi, "_").trim() + ".json";
}

/**
 * Builds the full path to a note file.
 * Always use path.join() — never string concatenation.
 */
function notePath(title: string): string {
  return path.join(NOTES_DIR, titleToFilename(title));
}

/** Shape of a note stored on disk. */
interface Note {
  title: string;
  content: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

// ─────────────────────────────────────────────
// 5. ZOD SCHEMAS — input validation
// ─────────────────────────────────────────────
//
// Define these once here so they're reused in both
// the tool definitions (for JSON Schema generation)
// and the handlers (for runtime validation).
//
// z.string()             → must be a string
// .min(1)                → must not be empty
// .optional()            → field may be absent
// .default([])           → absent = empty array

const CreateNoteInput = z.object({
  title: z.string().min(1, "Title cannot be empty"),
  content: z.string().min(1, "Content cannot be empty"),
  tags: z.array(z.string()).optional().default([]),
});

const ReadNoteInput = z.object({
  title: z.string().min(1),
});

const ListNotesInput = z.object({
  // No required fields — list_notes takes no arguments.
  // We still parse {} through Zod for consistency.
});

const SearchNotesInput = z.object({
  query: z.string().min(1, "Search query cannot be empty"),
  caseSensitive: z.boolean().optional().default(false),
});

// ─────────────────────────────────────────────
// 6. HANDLER: list available tools
// ─────────────────────────────────────────────
//
// Claude Desktop calls this once on connection to
// discover what your server can do. Return an array
// of tool definitions with name, description, and
// inputSchema (JSON Schema format).
//
// The description is Claude's instruction manual —
// write it clearly so Claude knows when to use each tool.

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "create_note",
      description:
        "Create a new note and save it to disk. " +
        "Use this when the user wants to save, write, or record something. " +
        "Returns a confirmation with the note title.",
      inputSchema: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "The note title. Used as the filename. Must be unique.",
          },
          content: {
            type: "string",
            description: "The full body text of the note.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of tags for categorisation, e.g. ['work', 'todo']",
          },
        },
        required: ["title", "content"],
      },
    },

    {
      name: "read_note",
      description:
        "Read the full content of a saved note by its title. " +
        "Use this when the user asks to see, open, or retrieve a specific note. " +
        "Returns the note content or a not-found message.",
      inputSchema: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "The exact title of the note to read.",
          },
        },
        required: ["title"],
      },
    },

    {
      name: "list_notes",
      description:
        "List all saved notes with their titles, tags, and creation dates. " +
        "Use this when the user asks what notes exist, or wants an overview. " +
        "Returns a formatted list or a message if no notes exist yet.",
      inputSchema: {
        type: "object",
        properties: {},
        // No required fields — this tool takes no arguments.
      },
    },

    {
      name: "search_notes",
      description:
        "Search through all notes for a keyword or phrase. " +
        "Searches both titles and content. " +
        "Use this when the user wants to find notes about a topic. " +
        "Returns matching note titles and a snippet of matching content.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The keyword or phrase to search for.",
          },
          caseSensitive: {
            type: "boolean",
            description: "If true, search is case-sensitive. Default: false.",
          },
        },
        required: ["query"],
      },
    },
  ],
}));

// ─────────────────────────────────────────────
// 7. HANDLER: execute tool calls
// ─────────────────────────────────────────────
//
// Claude calls this when it decides to use one of your tools.
// request.params contains:
//   name      → which tool ("create_note", "read_note", etc.)
//   arguments → the raw input object from Claude
//
// Pattern for every tool:
//   1. Parse + validate input with Zod (.parse throws on bad data)
//   2. Do the work (file I/O, API call, DB query, etc.)
//   3. Return { content: [{ type: "text", text: "..." }] }
//
// NEVER return undefined or throw unhandled — always return a content array.

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  // ── Tool: create_note ──────────────────────
  if (name === "create_note") {
    // Validate inputs. Zod throws a ZodError with a clear message
    // if anything is wrong — the SDK catches it and returns a
    // structured error to Claude.
    const { title, content, tags } = CreateNoteInput.parse(args);

    const filepath = notePath(title);

    // Check if a note with this title already exists.
    try {
      await fs.access(filepath);
      // If we reach here, the file exists — return an error message.
      return {
        content: [
          {
            type: "text",
            text: `A note titled "${title}" already exists. Choose a different title or use update_note.`,
          },
        ],
      };
    } catch {
      // File doesn't exist — good, we can create it.
    }

    const now = new Date().toISOString();
    const note: Note = {
      title,
      content,
      tags,
      createdAt: now,
      updatedAt: now,
    };

    // Write the note as formatted JSON.
    // null, 2 = pretty-print with 2-space indentation.
    await fs.writeFile(filepath, JSON.stringify(note, null, 2), "utf8");

    const tagLine = tags.length > 0 ? ` | Tags: ${tags.join(", ")}` : "";
    return {
      content: [
        {
          type: "text",
          text: `✓ Note created: "${title}"${tagLine}`,
        },
      ],
    };
  }

  // ── Tool: read_note ────────────────────────
  if (name === "read_note") {
    const { title } = ReadNoteInput.parse(args);
    const filepath = notePath(title);

    try {
      const raw = await fs.readFile(filepath, "utf8");
      const note: Note = JSON.parse(raw);

      // Return a nicely formatted response Claude can present to the user.
      const tagLine =
        note.tags.length > 0 ? `\nTags: ${note.tags.join(", ")}` : "";
      const dateLine = `\nSaved: ${new Date(note.createdAt).toLocaleString()}`;

      return {
        content: [
          {
            type: "text",
            text: `# ${note.title}${tagLine}${dateLine}\n\n${note.content}`,
          },
        ],
      };
    } catch (err) {
      // The file doesn't exist or is corrupt.
      // Return a friendly message — don't crash the server.
      return {
        content: [
          {
            type: "text",
            text: `Note "${title}" not found. Use list_notes to see all available notes.`,
          },
        ],
      };
    }
  }

  // ── Tool: list_notes ───────────────────────
  if (name === "list_notes") {
    ListNotesInput.parse(args); // validates {} — good habit even for no-arg tools

    const files = await fs.readdir(NOTES_DIR);
    const noteFiles = files.filter((f) => f.endsWith(".json"));

    if (noteFiles.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: "No notes saved yet. Use create_note to create your first note.",
          },
        ],
      };
    }

    // Read each note to get its metadata (title, tags, date).
    const summaries: string[] = [];

    for (const file of noteFiles) {
      try {
        const raw = await fs.readFile(path.join(NOTES_DIR, file), "utf8");
        const note: Note = JSON.parse(raw);
        const tagPart =
          note.tags.length > 0 ? ` [${note.tags.join(", ")}]` : "";
        const date = new Date(note.createdAt).toLocaleDateString();
        summaries.push(`• ${note.title}${tagPart} — ${date}`);
      } catch {
        // Skip corrupt files silently.
        summaries.push(`• ${file} (unreadable)`);
      }
    }

    return {
      content: [
        {
          type: "text",
          text: `${summaries.length} note(s):\n\n${summaries.join("\n")}`,
        },
      ],
    };
  }

  // ── Tool: search_notes ─────────────────────
  if (name === "search_notes") {
    const { query, caseSensitive } = SearchNotesInput.parse(args);

    const files = await fs.readdir(NOTES_DIR);
    const noteFiles = files.filter((f) => f.endsWith(".json"));

    if (noteFiles.length === 0) {
      return {
        content: [{ type: "text", text: "No notes to search yet." }],
      };
    }

    const results: string[] = [];
    const searchTerm = caseSensitive ? query : query.toLowerCase();

    for (const file of noteFiles) {
      try {
        const raw = await fs.readFile(path.join(NOTES_DIR, file), "utf8");
        const note: Note = JSON.parse(raw);

        const titleToSearch = caseSensitive
          ? note.title
          : note.title.toLowerCase();
        const contentToSearch = caseSensitive
          ? note.content
          : note.content.toLowerCase();
        const tagsToSearch = note.tags.map((t) =>
          caseSensitive ? t : t.toLowerCase()
        );

        const titleMatch = titleToSearch.includes(searchTerm);
        const contentMatch = contentToSearch.includes(searchTerm);
        const tagMatch = tagsToSearch.some((t) => t.includes(searchTerm));

        if (titleMatch || contentMatch || tagMatch) {
          // Find and show the line in content where the match occurs.
          let snippet = "";
          if (contentMatch) {
            const idx = contentToSearch.indexOf(searchTerm);
            const start = Math.max(0, idx - 40);
            const end = Math.min(note.content.length, idx + 80);
            snippet = `  "${note.content.slice(start, end).trim()}…"`;
          }
          const matchType = titleMatch
            ? "title"
            : tagMatch
            ? "tag"
            : "content";
          results.push(`• ${note.title} (matched in ${matchType})\n${snippet}`);
        }
      } catch {
        // Skip corrupt files.
      }
    }

    if (results.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `No notes found matching "${query}".`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: `Found ${results.length} match(es) for "${query}":\n\n${results.join("\n\n")}`,
        },
      ],
    };
  }

  // ─────────────────────────────────────────────
  // Fallback — unknown tool name
  // This should never happen in normal operation,
  // but makes bugs immediately visible if it does.
  // ─────────────────────────────────────────────
  throw new Error(
    `Unknown tool: "${name}". Available tools: create_note, read_note, list_notes, search_notes`
  );
});

import http from "http";

// ── HEALTH CHECK SERVER ──────────────────────────────────
// Railway needs an HTTP port to confirm your service is alive
// This tiny server just says "OK" when Railway checks it
const PORT = process.env.PORT || 3000;

http.createServer((req, res) => {
  res.writeHead(200);
  res.end("Task Manager MCP Server is running!");
}).listen(PORT, () => {
  console.error(`Health check server listening on port ${PORT}`);
});



// ─────────────────────────────────────────────
// 8. START THE SERVER
// ─────────────────────────────────────────────

async function main() {
  // StdioServerTransport connects stdin (incoming) and stdout (outgoing).
  // The MCP protocol runs over these streams as newline-delimited JSON.
  const transport = new StdioServerTransport();

  // connect() starts the message loop and never returns.
  // From this point the server is live and accepting requests.
  await server.connect(transport);

  // IMPORTANT: always use console.error for logging, never console.log.
  // stdout is reserved for the MCP protocol — any console.log output
  // will corrupt the JSON stream and break the connection silently.
  console.error(`Notes MCP server running | notes dir: ${NOTES_DIR}`);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});