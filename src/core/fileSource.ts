// Read access to one metadata folder. The extension never writes.
export interface FileSource {
  /** Display name, e.g. "orders/metadata". */
  readonly label: string;
  /** Names of the files directly in the folder. */
  list(): Promise<string[]>;
  read(name: string): Promise<Uint8Array>;
}

/** FileSource over an in-memory map (tests, preview). */
export function memorySource(label: string, files: Map<string, Uint8Array>): FileSource {
  return {
    label,
    list: async () => [...files.keys()],
    read: async (name) => {
      const f = files.get(name);
      if (!f) throw new Error(`file not found: ${name}`);
      return f;
    },
  };
}
