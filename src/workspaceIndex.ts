import * as path from 'node:path';
import * as vscode from 'vscode';
import { analyzeHtmlRubySource, analyzeRubySource, FileSymbolTable, ScopeNode, SymbolInfo } from './symbolAnalyzer';

export { analyzeHtmlRubySource } from './symbolAnalyzer';

const UPDATE_DELAY_MS = 250;
type ReadFile = (uri: vscode.Uri) => Thenable<Uint8Array>;

function fileKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extensionOf(filePath: string): string {
	return path.extname(filePath).toLowerCase();
}

function rubyDocument(document: vscode.TextDocument): boolean {
	return document.uri.scheme === 'file' && ['.rb', '.html'].includes(extensionOf(document.uri.fsPath));
}

/** Shared workspace cache for Ruby symbols and embedded Ruby script blocks. */
export class WorkspaceIndex implements vscode.Disposable {
	private readonly tables = new Map<string, FileSymbolTable>();
	private readonly disposables: vscode.Disposable[] = [];
	private readonly pending = new Map<string, NodeJS.Timeout>();
	private readonly generations = new Map<string, number>();
	private initialization: Promise<void> | undefined;
	private disposed = false;

	constructor(private readonly readFile: ReadFile = uri => vscode.workspace.fs.readFile(uri)) {}

	async initialize(): Promise<void> {
		if (this.initialization) {
			return this.initialization;
		}
		this.initialization = this.initializeInternal();
		return this.initialization;
	}

	private async initializeInternal(): Promise<void> {
		const watcher = vscode.workspace.createFileSystemWatcher('**/*.{rb,html}');
		this.disposables.push(
			vscode.workspace.onDidChangeTextDocument(event => this.scheduleDocument(event.document)),
			vscode.workspace.onDidOpenTextDocument(document => {
				if (rubyDocument(document)) {
					this.scheduleDocument(document);
				}
			}),
			vscode.workspace.onDidCloseTextDocument(document => this.documentClosed(document)),
			vscode.workspace.onDidCreateFiles(event => {
				for (const uri of event.files) {
					if (extensionOf(uri.fsPath) === '.rb') {
						void this.updateFile(uri);
					}
				}
			}),
			vscode.workspace.onDidDeleteFiles(event => {
				for (const uri of event.files) {
					this.remove(uri.fsPath);
				}
			}),
			vscode.workspace.onDidRenameFiles(event => {
				for (const { oldUri, newUri } of event.files) {
					this.remove(oldUri.fsPath);
					if (extensionOf(newUri.fsPath) === '.rb') {
						void this.updateFile(newUri);
					}
				}
			}),
			watcher,
			watcher.onDidCreate(uri => {
				const openDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
				if (openDocument) {
					this.scheduleDocument(openDocument);
				} else if (extensionOf(uri.fsPath) === '.rb') {
					void this.updateFile(uri);
				}
			}),
			watcher.onDidChange(uri => {
				const openDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
				if (openDocument) {
					this.scheduleDocument(openDocument);
				} else if (extensionOf(uri.fsPath) === '.rb') {
					void this.updateFile(uri);
				}
			}),
			watcher.onDidDelete(uri => this.remove(uri.fsPath))
		);

		const rubyUris = await vscode.workspace.findFiles('**/*.rb');
		const openHtml = vscode.workspace.textDocuments.filter(document =>
			rubyDocument(document) && extensionOf(document.uri.fsPath) === '.html');
		await Promise.all([
			...rubyUris.map(uri => this.updateFile(uri)),
			...openHtml.map(document => this.updateDocument(document))
		]);
	}

	/** Returns the containing scopes, from global to the most specific child. */
	getScopeAt(filePath: string, line: number): ScopeNode[] {
		const root = this.tables.get(fileKey(filePath))?.rootScope;
		if (!root || line < root.startLine || line > root.endLine) {
			return [];
		}
		const scopes = [root];
		let children = root.children;
		while (true) {
			const child = children
				.filter(candidate => candidate.startLine <= line && candidate.endLine >= line)
				.sort((left, right) => right.startLine - left.startLine || left.endLine - right.endLine)[0];
			if (!child) {
				break;
			}
			scopes.push(child);
			children = child.children;
		}
		return scopes;
	}

	/**
	 * Resolves a name in lexical order, then in the rest of the current file and
	 * finally in other indexed files.
	 */
	findSymbol(filePath: string, line: number, name: string): SymbolInfo | undefined {
		const key = fileKey(filePath);
		const table = this.tables.get(key);
		if (!table) {
			return undefined;
		}
		const scopes = this.getScopeAt(filePath, line);
		if (scopes.length === 0) {
			return undefined;
		}
		const symbolKinds = this.getSymbolKinds(name);

		let localsVisible = true;
		let variablesVisible = true;
		for (const scope of [...scopes].reverse()) {
			let kinds = symbolKinds;
			if (!localsVisible) {
				kinds = kinds.filter(kind => kind !== 'lvar' && kind !== 'param');
			}
			if (!variablesVisible) {
				kinds = kinds.filter(kind => kind !== 'ivar' && kind !== 'cvar');
			}
			const visibleSymbols = scope.symbols.filter(candidate =>
				(candidate.kind !== 'lvar' && candidate.kind !== 'param') || candidate.line <= line);
			const symbol = this.findByKind(visibleSymbols, name, kinds);
			if (symbol) {
				return symbol;
			}
			if (scope.type === 'method' || scope.type === 'class' || scope.type === 'module') {
				localsVisible = false;
			}
			if (scope.type === 'class' || scope.type === 'module') {
				variablesVisible = false;
			}
		}

		const sharedKinds = this.getSymbolKinds(name, true);
		const variableKinds = sharedKinds.filter(kind => kind === 'ivar' || kind === 'cvar');
		const ownerKinds = sharedKinds.filter(kind => kind !== 'ivar' && kind !== 'cvar');
		const owner = this.findVariableOwner(scopes);
		const ownerVariable = variableKinds.length > 0
			? this.findInOwnerScope(owner, name, variableKinds)
			: undefined;
		if (ownerVariable) {
			return ownerVariable;
		}
		const currentFileSymbol = this.findInTree(table.rootScope, name, ownerKinds);
		if (currentFileSymbol) {
			return currentFileSymbol;
		}
		for (const [otherKey, otherTable] of this.tables) {
			if (otherKey === key) {
				continue;
			}
			const symbol = this.findInTree(otherTable.rootScope, name, ownerKinds);
			if (symbol) {
				return symbol;
			}
		}
		return undefined;
	}

	private getSymbolKinds(name: string, isSharedKind: boolean = false): SymbolInfo['kind'][] {
		if (name.startsWith('@@')) {
			return ['cvar'];
		} else if (name.startsWith('@')) {
			return ['ivar'];
		} else if (/^[A-Z]/.test(name)) {
			return ['constant', 'class', 'module', 'method'];
		}
		return isSharedKind ? ['method'] : ['lvar', 'param', 'method'];
	}

	/** Returns the innermost class, module, or global scope owning member variables. */
	private findVariableOwner(scopes: ScopeNode[]): ScopeNode {
		return [...scopes].reverse().find(scope => scope.type === 'class' || scope.type === 'module') ?? scopes[0];
	}

	/**
	 * Searches member variables within one owner without crossing another class
	 * or module boundary. Methods and blocks remain part of the owner's context.
	 */
	private findInOwnerScope(scope: ScopeNode, name: string, kinds: SymbolInfo['kind'][]): SymbolInfo | undefined {
		const direct = this.findByKind(scope.symbols, name, kinds);
		if (direct) {
			return direct;
		}
		for (const child of scope.children) {
			if (child.type === 'class' || child.type === 'module') {
				continue;
			}
			const nested = this.findInOwnerScope(child, name, kinds);
			if (nested) {
				return nested;
			}
		}
		return undefined;
	}

	private findByKind(symbols: SymbolInfo[], name: string, kinds: SymbolInfo['kind'][]): SymbolInfo | undefined {
		for (const kind of kinds) {
			const symbol = [...symbols].reverse().find(candidate => candidate.name === name && candidate.kind === kind);
			if (symbol) {
				return symbol;
			}
		}
		return undefined;
	}

	private findInTree(scope: ScopeNode, name: string, kinds: SymbolInfo['kind'][]): SymbolInfo | undefined {
		const direct = this.findByKind(scope.symbols, name, kinds);
		if (direct) {
			return direct;
		}
		for (const child of scope.children) {
			const nested = this.findInTree(child, name, kinds);
			if (nested) {
				return nested;
			}
		}
		return undefined;
	}

	private scheduleDocument(document: vscode.TextDocument): void {
		if (!rubyDocument(document) || this.disposed) {
			return;
		}
		const key = fileKey(document.uri.fsPath);
		const generation = this.nextGeneration(key);
		const existing = this.pending.get(key);
		if (existing) {
			clearTimeout(existing);
		}
		this.pending.set(key, setTimeout(() => {
			this.pending.delete(key);
			void this.updateDocument(document, generation);
		}, UPDATE_DELAY_MS));
	}

	private async updateDocument(document: vscode.TextDocument, generation = this.nextGeneration(fileKey(document.uri.fsPath))): Promise<void> {
		if (!rubyDocument(document) || this.disposed) {
			return;
		}
		const extension = extensionOf(document.uri.fsPath);
		const table = extension === '.html'
			? analyzeHtmlRubySource(document.uri.fsPath, document.getText())
			: analyzeRubySource(document.uri.fsPath, document.getText());
		const key = fileKey(document.uri.fsPath);
		if (!this.disposed && this.generations.get(key) === generation) {
			this.tables.set(key, table);
		}
	}

	private async updateFile(uri: vscode.Uri): Promise<void> {
		if (uri.scheme !== 'file' || this.disposed) {
			return;
		}
		const key = fileKey(uri.fsPath);
		const generation = this.nextGeneration(key);
		const openDocument = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
		if (openDocument) {
			await this.updateDocument(openDocument, generation);
			return;
		}
		let bytes: Uint8Array;
		try {
			bytes = await this.readFile(uri);
		} catch (error) {
			console.warn(`Failed to index Ruby file "${uri.fsPath}":`, error);
			return;
		}
		if (!this.disposed && this.generations.get(key) === generation) {
			this.tables.set(key, analyzeRubySource(uri.fsPath, Buffer.from(bytes).toString('utf8')));
		}
	}

	private documentClosed(document: vscode.TextDocument): void {
		if (document.uri.scheme !== 'file') {
			return;
		}
		const extension = extensionOf(document.uri.fsPath);
		if (extension === '.html') {
			this.remove(document.uri.fsPath);
		} else if (extension === '.rb') {
			this.remove(document.uri.fsPath);
			void this.updateFile(document.uri);
		}
	}

	private remove(filePath: string): void {
		const key = fileKey(filePath);
		this.nextGeneration(key);
		const timer = this.pending.get(key);
		if (timer) {
			clearTimeout(timer);
			this.pending.delete(key);
		}
		this.tables.delete(key);
	}

	private nextGeneration(key: string): number {
		const generation = (this.generations.get(key) ?? 0) + 1;
		this.generations.set(key, generation);
		return generation;
	}

	dispose(): void {
		this.disposed = true;
		for (const timer of this.pending.values()) {
			clearTimeout(timer);
		}
		this.pending.clear();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.tables.clear();
	}
}
