import { readFile } from 'node:fs/promises';

/** Minimal parse result exposed by the Prism JavaScript bindings. */
export interface PrismParseResult {
	/** Partially or fully parsed program node. */
	value: unknown;
	/** Comments discovered while parsing the source. */
	comments: unknown[];
	/** Syntax errors; these do not prevent use of the partial AST. */
	errors: unknown[];
}

/** Function backed by an initialized Prism WebAssembly instance. */
export type PrismParser = (source: Uint8Array, options?: object) => PrismParseResult;

/** Shared initialization promise used to compile and instantiate Prism only once. */
let parserPromise: Promise<PrismParser> | undefined;

/**
 * Loads ESM modules from the extension's CommonJS output without TypeScript
 * rewriting the dynamic import.
 */
const importModule = new Function('specifier', 'return import(specifier)') as (
	specifier: string
) => Promise<unknown>;

/** Subset of the browser WASI shim used by Prism. */
interface WasiShim {
	/** WASI snapshot preview 1 imports for WebAssembly instantiation. */
	wasiImport: WebAssembly.ModuleImports;
	/** Initializes a reactor-style WebAssembly instance. */
	initialize(instance: WebAssembly.Instance): void;
}

/** Shape of the browser WASI shim module. */
interface WasiModule {
	/** Portable WASI implementation constructor. */
	WASI: new (args: string[], env: string[], fds: unknown[]) => WasiShim;
}

/** Shape of Prism's JavaScript deserialization entry point. */
interface ParsePrismModule {
	/** Parses UTF-8 bytes using the exports of an initialized Prism instance. */
	parsePrism(exports: WebAssembly.Exports, source: Uint8Array, options?: object): unknown;
}

/**
 * Loads and compiles prism.wasm once, returning the parser backed by that
 * single WebAssembly instance.
 *
 * @returns A shared parser function backed by the initialized Prism instance.
 * @throws If the WASM module or either runtime module cannot be loaded.
 */
export async function getPrismParser(): Promise<PrismParser> {
	if (!parserPromise) {
		parserPromise = Promise.all([
			importModule('@bjorn3/browser_wasi_shim') as Promise<WasiModule>,
			importModule('@ruby/prism/src/parsePrism.js') as Promise<ParsePrismModule>,
			readFile(require.resolve('@ruby/prism/src/prism.wasm'))
		])
			.then(async ([wasiModule, prismModule, wasmBytes]) => {
				const module = await WebAssembly.compile(wasmBytes);
				const wasi = new wasiModule.WASI([], [], []);
				const instance = await WebAssembly.instantiate(module, {
					wasi_snapshot_preview1: wasi.wasiImport
				});
				wasi.initialize(instance);
				return (source: Uint8Array, options?: object) =>
					prismModule.parsePrism(instance.exports, source, options) as PrismParseResult;
			})
			.catch(error => {
				parserPromise = undefined;
				throw new Error(`Failed to initialize @ruby/prism: ${String(error)}`, { cause: error });
			});
	}
	return parserPromise;
}

/** Maps Prism UTF-8 byte offsets to one-based lines and zero-based UTF-16 columns. */
export class LineMap {
	/** UTF-8 representation whose byte offsets match Prism locations. */
	private readonly bytes: Buffer;
	/** UTF-8 byte offset of the start of each source line. */
	private readonly lineStarts: number[] = [0];

	/**
	 * Builds a byte-to-position map for a source string.
	 *
	 * @param source Original source text used to create the Prism AST.
	 */
	constructor(source: string) {
		this.bytes = Buffer.from(source, 'utf8');
		for (let offset = 0; offset < this.bytes.length; offset++) {
			if (this.bytes[offset] === 0x0a) {
				this.lineStarts.push(offset + 1);
			}
		}
	}

	/**
	 * Returns the one-based line containing a byte offset.
	 *
	 * @param byteOffset Prism UTF-8 byte offset, clamped to the source bounds.
	 */
	lineAt(byteOffset: number): number {
		const offset = this.clamp(byteOffset);
		let low = 0;
		let high = this.lineStarts.length - 1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			if (this.lineStarts[middle] <= offset) {
				low = middle + 1;
			} else {
				high = middle - 1;
			}
		}
		return Math.max(1, low);
	}

	/**
	 * Returns the zero-based UTF-16 column containing a byte offset.
	 *
	 * @param byteOffset Prism UTF-8 byte offset, clamped to the source bounds.
	 */
	columnAt(byteOffset: number): number {
		const offset = this.clamp(byteOffset);
		const line = this.lineAt(offset);
		return this.bytes.subarray(this.lineStartByteOffset(line), offset).toString('utf8').length;
	}

	/**
	 * Converts a byte offset into a one-based line and zero-based UTF-16 column.
	 *
	 * @param byteOffset Prism UTF-8 byte offset.
	 */
	positionAt(byteOffset: number): { line: number; column: number } {
		const offset = this.clamp(byteOffset);
		return { line: this.lineAt(offset), column: this.columnAt(offset) };
	}

	/**
	 * Returns the UTF-8 byte offset at which a one-based line begins.
	 *
	 * @param line One-based line number, clamped to the available line range.
	 */
	lineStartByteOffset(line: number): number {
		return this.lineStarts[Math.max(0, Math.min(this.lineStarts.length - 1, line - 1))];
	}

	/** Returns the number of logical lines in the source. */
	lineCount(): number {
		return this.lineStarts.length;
	}

	/**
	 * Decodes the source text between two UTF-8 byte offsets.
	 *
	 * @param startByteOffset Inclusive start offset.
	 * @param endByteOffset Exclusive end offset.
	 */
	slice(startByteOffset: number, endByteOffset: number): string {
		return this.bytes.subarray(this.clamp(startByteOffset), this.clamp(endByteOffset)).toString('utf8');
	}

	/** Clamps an arbitrary byte offset to the encoded source range. */
	private clamp(byteOffset: number): number {
		return Math.max(0, Math.min(this.bytes.length, byteOffset));
	}
}
