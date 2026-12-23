import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';

export const CHUNK_BYTES = 1024;
export const OVERLAP_BYTES = 128;
export const CHUNK_REVISION = 'line-chunks-v1';
const MAX_FILE_BYTES = 4 * 1024 ** 2;
const MAX_CORPUS_BYTES = 16 * 1024 ** 2;
const MAX_CHUNKS = 20_000;

const textExtensions = new Set(['.md', '.txt', '.pdf']);
const codeExtensions = new Set([
  '.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '.sh', '.go',
  '.rs', '.c', '.cpp', '.h', '.java', '.sql', '.css', '.html',
]);
const excludedDirectories = new Set(['node_modules', 'dist', 'build', 'vendor', 'secrets', 'certs', 'qdrant_storage', 'openwebui_data']);
const secretName = /(?:^|[._-])(secret[s]?|credential[s]?|password[s]?|token[s]?|vault)(?:$|[._-])/i;
const secretContent = /-----BEGIN [^-\r\n]*PRIVATE KEY-----|\b(?:api[_-]?key|password|secret|access[_-]?token|private[_-]?key)\s*[:=]\s*(?:['"][^'"]{8,}['"]|[A-Za-z0-9._~+/-]{16,})|\b(?:ghp_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})/i;

export interface SourceLocation {
  path: string;
  section?: string;
  page?: number;
  startLine: number;
  endLine: number;
}

export interface DocumentChunk {
  id: string;
  text: string;
  contentHash: string;
  documentHash: string;
  source: SourceLocation;
}

interface Segment {
  text: string;
  startLine: number;
  page?: number;
  section?: string;
}

interface TextUnit {
  text: string;
  bytes: number;
  line: number;
}

/** Hash the supplied bytes or UTF-8 text as lowercase hex for revision and integrity checks. */
const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** Derive a stable Qdrant-compatible UUID from chunk identity. */
const pointId = (identity: string): string => {
  const hash = sha256(identity);
  const variant = ((parseInt(hash[16]!, 16) & 3) | 8).toString(16);

  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
};

/** Check lexical containment, including equality. Resolve symlinks before calling this helper. */
const contained = (directory: string, candidate: string): boolean => {
  const path = relative(directory, candidate);

  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
};

/** Resolve the explicit corpus root against the operator-approved directories. */
const resolveCorpusRoot = async (root: string, allowedRoots: string[]): Promise<string> => {
  if (!allowedRoots.length || basename(root).startsWith('.') || secretName.test(basename(root))) {
    throw new Error('An authorized visible corpus root is required');
  }

  const resolved = await realpath(root);
  const allowed = await Promise.all(allowedRoots.map(path => realpath(path)));

  if (basename(resolved).startsWith('.') || secretName.test(basename(resolved))) {
    throw new Error('Excluded corpus root');
  }

  if (!allowed.some(path => contained(path, resolved))) {
    throw new Error('Corpus root is outside authorized directories');
  }

  return resolved;
};

/** Read bounded files without following a final-component symlink. */
const readDocument = async (path: string): Promise<Buffer> => {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);

  try {
    const before = await file.stat();

    if (!before.isFile() || before.size > MAX_FILE_BYTES) {
      throw new Error('Document exceeds the file budget');
    }

    // Read exactly the initially observed bytes instead of an unbounded growing file.
    const bytes = Buffer.alloc(before.size);
    let offset = 0;

    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset);

      if (!result.bytesRead) {
        break;
      }

      offset += result.bytesRead;
    }

    const after = await file.stat();

    if (offset !== bytes.length || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
      throw new Error('Document changed during ingestion');
    }

    return bytes;
  } finally {
    await file.close();
  }
};

/** Extract PDF text per page through stdin, avoiding shell execution or path races. */
const pdfText = (bytes: Buffer): Promise<string> => new Promise((resolve, reject) => {
  const child = execFile('pdftotext', ['-layout', '-enc', 'UTF-8', '-', '-'], {
    timeout: 15_000,
    maxBuffer: MAX_FILE_BYTES,
    encoding: 'utf8',
  }, (error, stdout) => {
    if (error) {
      reject(new Error('PDF extraction failed'));
    } else {
      resolve(stdout);
    }
  });

  child.stdin?.on('error', () => {});
  child.stdin?.end(bytes);
});

/** Preserve Markdown heading boundaries and PDF page boundaries. */
const segments = (text: string, extension: string): Segment[] => {
  if (extension === '.pdf') {
    return text.split('\f').map((page, index) => ({ text: page, startLine: 1, page: index + 1 }));
  }

  if (extension !== '.md') {
    return [{ text, startLine: 1 }];
  }

  const result: Segment[] = [];
  let lines: string[] = [];
  let section: string | undefined;
  let startLine = 1;
  let fence: string | undefined;

  text.split('\n').forEach((line, index) => {
    // A heading inside a fenced code block is still part of the current section.
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const heading = !fence && !marker ? /^#{1,6}\s+(.+)$/.exec(line)?.[1]?.trim() : undefined;

    if (marker && !fence) {
      fence = marker;
    } else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length) {
      fence = undefined;
    }

    if (heading) {
      if (lines.length) {
        result.push({ text: lines.join('\n'), startLine, section });
      }

      lines = [];
      section = heading;
      startLine = index + 1;
    }

    lines.push(line);
  });

  if (lines.length) {
    result.push({ text: lines.join('\n'), startLine, section });
  }

  return result;
};

/** Split long source lines at Unicode boundaries while preserving line numbers. */
const textUnits = (segment: Segment): TextUnit[] => {
  const units: TextUnit[] = [];

  segment.text.split('\n').forEach((line, index, lines) => {
    const sourceLine = segment.startLine + index;
    const fullLine = index < lines.length - 1 ? line + '\n' : line;
    let text = '';
    let bytes = 0;

    for (const character of fullLine) {
      const size = Buffer.byteLength(character);

      if (bytes + size > CHUNK_BYTES) {
        units.push({ text, bytes, line: sourceLine });
        text = '';
        bytes = 0;
      }

      text += character;
      bytes += size;
    }

    if (text) {
      units.push({ text, bytes, line: sourceLine });
    }
  });

  return units;
};

/**
 * Split one document into byte-bounded windows within each section or page.
 * Carry trailing lines forward when they fit so nearby context survives chunk boundaries.
 *
 * @param path Corpus-relative path retained for citations.
 * @param documentHash Digest of the source document before text extraction.
 * @param text Extracted text, including page separators for PDFs.
 * @param extension File suffix used to select section and page boundaries.
 * @returns Chunks in reading order with stable IDs and source locations.
 */
const chunkDocument = (path: string, documentHash: string, text: string, extension: string): DocumentChunk[] => {
  const chunks: DocumentChunk[] = [];

  for (const segment of segments(text, extension)) {
    let current: TextUnit[] = [];
    let bytes = 0;

    /** Append the current window with its source coordinates and deterministic point ID. */
    const emit = () => {
      const content = current.map(unit => unit.text).join('');
      const first = current[0];
      const last = current.at(-1);

      if (!content.trim() || !first || !last) {
        return;
      }

      const contentHash = sha256(content);
      const source: SourceLocation = { path, startLine: first.line, endLine: last.line };

      if (segment.section !== undefined) {
        source.section = segment.section;
      }

      if (segment.page !== undefined) {
        source.page = segment.page;
      }

      chunks.push({
        id: pointId(JSON.stringify([path, documentHash, chunks.length, contentHash])),
        text: content,
        contentHash,
        documentHash,
        source,
      });
    };

    for (const unit of textUnits(segment)) {
      if (bytes + unit.bytes > CHUNK_BYTES) {
        emit();

        // Carry only a bounded suffix, leaving room for the next unit.
        const overlap: TextUnit[] = [];
        let overlapBytes = 0;

        for (const previous of [...current].reverse()) {
          if (overlapBytes + previous.bytes > OVERLAP_BYTES
              || overlapBytes + previous.bytes + unit.bytes > CHUNK_BYTES) {
            break;
          }

          overlap.unshift(previous);
          overlapBytes += previous.bytes;
        }

        current = overlap;
        bytes = overlapBytes;
      }

      current.push(unit);
      bytes += unit.bytes;
    }

    emit();
  }

  return chunks;
};

/**
 * Build an in-memory snapshot of authorized visible files without following symlinks.
 *
 * @param root Directory to resolve and check before traversing its contents.
 * @param allowedRoots Operator-approved directories that constrain the scan.
 * @param enabledCode Permitted code suffixes in addition to Markdown, text and PDF.
 * @returns Extracted document count, ordered chunks and the count excluded by secret detection.
 * @throws If authorization, extraction or size checks fail, or no usable documents remain.
 */
const collectCorpus = async (root: string, allowedRoots: string[], enabledCode: string[] = [...codeExtensions]) => {
  const directory = await resolveCorpusRoot(root, allowedRoots);
  const extensions = new Set([...textExtensions, ...enabledCode]);

  if (enabledCode.some(extension => !codeExtensions.has(extension))) {
    throw new Error('Unsupported source code extension');
  }

  const chunks: DocumentChunk[] = [];
  let documents = 0;
  let skippedSecrets = 0;
  let corpusBytes = 0;

  /** Visit eligible files recursively and accumulate chunks under the shared corpus budgets. */
  const walk = async (parent: string): Promise<void> => {
    const entries = await readdir(parent, { withFileTypes: true });

    // Stable ordering keeps the revision independent of filesystem traversal order.
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink() || excludedDirectories.has(entry.name) || secretName.test(entry.name)) {
        skippedSecrets += Number(secretName.test(entry.name));
        continue;
      }

      const path = join(parent, entry.name);
      const resolved = await realpath(path);

      if (!contained(directory, resolved)) {
        throw new Error('Document resolved outside the corpus root');
      }

      if (entry.isDirectory()) {
        await walk(resolved);
        continue;
      }

      const extension = extname(entry.name).toLowerCase();

      if (!entry.isFile() || !extensions.has(extension)) {
        continue;
      }

      const bytes = await readDocument(resolved);
      const extracted = extension === '.pdf'
        ? await pdfText(bytes)
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes);

      if (secretContent.test(extracted)) {
        skippedSecrets++;
        continue;
      }

      const text = extracted.replace(/\r\n|\r/g, '\n');

      if (!text.trim()) {
        continue;
      }

      corpusBytes += Buffer.byteLength(text);

      if (corpusBytes > MAX_CORPUS_BYTES) {
        throw new Error('Corpus exceeds the ingestion memory budget');
      }

      const sourcePath = relative(directory, resolved).split(sep).join('/');
      chunks.push(...chunkDocument(sourcePath, sha256(bytes), text, extension));
      documents++;

      if (chunks.length > MAX_CHUNKS) {
        throw new Error('Corpus contains too many chunks');
      }
    }
  };

  await walk(directory);

  if (!chunks.length) {
    throw new Error('No extractable authorized documents');
  }

  return { documents, chunks, skippedSecrets };
};

export { collectCorpus, chunkDocument, sha256 };
