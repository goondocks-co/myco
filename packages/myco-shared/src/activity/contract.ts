/**
 * What a plugin extends Myco with: which calls are its tool's, and what they are for. Data only: how
 * a harness spells a call is Myco's to know (`calls.ts`, `commands.ts`), and so is what a call counts as (`recognise.ts`).
 * For their authors it is written out in `docs/plugins.md`.
 */
export interface PluginManifest {
  readonly format: number;
  /** What is stored of the tool. It never changes, where its name may. */
  readonly id: string;
  /** What people read. */
  readonly name: string;
  readonly recognise: ToolCalls;
  readonly show?: {
    /**
     * What it is called for, in words: by the name of its server's tool, with `:` and the operation where it has several,
     * or by the first words of its command. Any other use of it counts as `OTHER_ACTION`.
     */
    readonly actions?: Readonly<Record<string, string>>;
  };
  /** How its tool marks the messages it brings into a session (`messages.ts`). */
  readonly messages?: MessageMarks;
  readonly lineage?: {
    /** Which of its uses give a session's work away and which take it. Two sessions that name one value belong together. */
    readonly handedWork: { readonly gave: readonly EvidenceOfCall[]; readonly took: readonly (EvidenceOfCall | EvidenceOfStart)[] };
  };
}

/** The tags a tool puts around a message, in its own names. */
export interface MessageMarks {
  readonly tag: string;
  /** The attribute with the value that only a message of the session's own person has. */
  readonly person: { readonly attribute: string; readonly is: string };
  /** The attribute that names anyone else. */
  readonly sender: string;
  /** The tag around what a message answers, and the attribute that has one value on both. */
  readonly question?: { readonly tag: string; readonly key: string };
}

/** An action of the tool's server, and where its call holds the value: `asked` or `answer`, then field names. */
export interface EvidenceOfCall { readonly action: string; readonly exchange: string; readonly title?: string }
/** The member of `BAGGAGE` that holds the value in a session the tool started with its work. */
export interface EvidenceOfStart { readonly started: string }

/** Which calls are a tool's. */
export interface ToolCalls {
  /** The MCP servers that are this tool, by their exact names. */
  readonly servers?: readonly string[];
  /** How the names of its server's tools begin. With it, such a name is the tool's also where a harness names no server. */
  readonly toolPrefix?: string;
  /** The argument that says which operation of one of its tools a call is. */
  readonly operationField?: string;
  /** The programs that are this tool, by the names a command line starts them with. */
  readonly commands?: readonly string[];
  /** The command that calls a tool of its server: the words it starts with, the option that holds the arguments, and every option that takes the word after it. */
  readonly toolCommand?: { readonly words: string; readonly input: string; readonly valued: readonly string[] };
}

/** One thing a declared tool was called for. */
export interface ToolAction {
  /** The declared tool, by id. */
  tool: string;
  /** Which of its tools was called, by the name its server gives it, or which of its commands. */
  action: string;
  /** The operation the call named, for a tool that has several. */
  operation: string | null;
}

/** A command of a declared tool that its declaration does not name. What it was is not kept. */
export const OTHER_ACTION = 'other';

/** What one call did with declared tools. */
export interface CallActivity {
  actions: ToolAction[];
  /** Whether it did anything else beside one action, so that its failure is not told to be that action's. */
  shared: boolean;
}
