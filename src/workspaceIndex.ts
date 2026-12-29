import * as path from 'node:path';
import * as vscode from 'vscode';
import {
	analyzeHtmlRubySource,
	analyzeRubySource,
	FileSymbolTable,
	ScopeNode,
	SymbolInfo,
	SymbolKind,
	symbolAtLine
} from './symbolAnalyzer';
import { getPrismParser } from './prismLoader';

const UPDATE_DELAY_MS = 250;

/** Filesystem reader injectable for deterministic index tests. */
type ReadFile = (uri: vscode.Uri) => Thenable<Uint8Array>;

/** Produces a normalized case-insensitive path key on Windows. */
function fileKey(filePath: string): string {
	const resolved = path.resolve(filePath);
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Returns a lowercase file extension for index eligibility checks. */
function extensionOf(filePath: string): string {
	return path.extname(filePath).toLowerCase();
}

/** Returns whether a document is a local Ruby or HTML file eligible for indexing. */
function indexableDocument(document: vscode.TextDocument): boolean {
	return document.uri.scheme === 'file' && ['.rb', '.html'].includes(extensionOf(document.uri.fsPath));
}

/** Shared workspace cache for Ruby symbols and embedded Ruby script blocks. */
export class WorkspaceIndex implements vscode.Disposable {
	/** Symbol tables keyed by normalized file path. */
	private readonly tables = new Map<string, FileSymbolTable>();
	/** VS Code event subscriptions owned by the index. */
	private readonly disposables: vscode.Disposable[] = [];
	/** Pending debounced updates keyed by normalized file path. */
	private readonly pending = new Map<string, NodeJS.Timeout>();
	/** Generation counters preventing stale asynchronous writes. */
	private readonly generations = new Map<string, number>();
	/** Shared initialization operation. */
	private initialization: Promise<void> | undefined;
	/** Indicates that no further index work should be retained. */
	private disposed = false;

	/**
	 * Creates an empty workspace index.
	 *
	 * @param readFile Filesystem reader used for closed documents.
	 */
	constructor(private readonly readFile: ReadFile = uri => vscode.workspace.fs.readFile(uri)) {}

	/**
	 * Initializes Prism, subscribes to workspace changes, and indexes existing files.
	 *
	 * Repeated calls share the original initialization promise.
	 */
	async initialize(): Promise<void> {
		if (!this.initialization) {
			this.initialization = this.initializeInternal();
		}
		return this.initialization;
	}

	/** Performs one-time Prism and workspace index initialization. */
	private async initializeInternal(): Promise<void> {
		await getPrismParser();
		if (this.disposed) {
			return;
		}
		const watcher = vscode.workspace.createFileSystemWatcher('**/*.{rb,html}');
		this.disposables.push(
			vscode.workspace.onDidChangeTextDocument(event => this.scheduleDocument(event.document)),
			vscode.workspace.onDidOpenTextDocument(document => this.scheduleDocument(document)),
			vscode.workspace.onDidCloseTextDocument(document => this.documentClosed(document)),
			vscode.workspace.onDidCreateFiles(event => this.scheduleUris(event.files)),
			vscode.workspace.onDidDeleteFiles(event => {
				for (const uri of event.files) {
					this.remove(uri.fsPath);
				}
			}),
			vscode.workspace.onDidRenameFiles(event => {
				for (const change of event.files) {
					this.remove(change.oldUri.fsPath);
					this.scheduleUri(change.newUri);
				}
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(event => {
				for (const removed of event.removed) {
					this.removeFolder(removed);
				}
				for (const added of event.added) {
					void this.indexFolder(added)
						.catch(error => console.warn(`Failed to index Ruby workspace folder "${added.uri.fsPath}":`, error));
				}
			}),
			watcher,
			watcher.onDidCreate(uri => this.scheduleUri(uri)),
			watcher.onDidChange(uri => this.scheduleUri(uri)),
			watcher.onDidDelete(uri => this.remove(uri.fsPath))
		);

		const uris = await vscode.workspace.findFiles('**/*.{rb,html}');
		const open = vscode.workspace.textDocuments.filter(indexableDocument);
		const openKeys = new Set(open.map(document => fileKey(document.uri.fsPath)));
		await Promise.all([
			...uris.filter(uri => !openKeys.has(fileKey(uri.fsPath))).map(uri => this.updateFile(uri)),
			...open.map(document => this.updateDocument(document))
		]);
	}

	/**
	 * Returns the containing scopes, from global to the innermost scope.
	 *
	 * @param filePath Path of the indexed file.
	 * @param line One-based source line.
	 */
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
	 * Resolves a symbol using lexical scope and Ruby variable-kind boundaries.
	 *
	 * @param filePath Path of the file containing the lookup position.
	 * @param line One-based lookup line.
	 * @param name Ruby symbol name to resolve.
	 */
	findSymbol(filePath: string, line: number, name: string): SymbolInfo | undefined {
		const key = fileKey(filePath);
		const table = this.tables.get(key);
		const scopes = this.getScopeAt(filePath, line);
		if (!table || scopes.length === 0) {
			return undefined;
		}

		const kinds = this.kindsFor(name);
		const owner = [...scopes].reverse().find(scope => scope.type === 'class' || scope.type === 'module') ?? scopes[0];
		const ownerPath = this.namespacePath(scopes);
		const receiver = this.variableReceiver(scopes, owner);
		let localVisible = true;
		let memberVisible = true;
		let instanceMemberVisible = true;
		for (const scope of [...scopes].reverse()) {
			const visibleKinds = kinds.filter(kind =>
				(localVisible || kind !== 'lvar' && kind !== 'param') &&
				(memberVisible || kind !== 'ivar' && kind !== 'cvar') &&
				(instanceMemberVisible || kind !== 'ivar')
			);
			const visible = scope.symbols.filter(symbol =>
				(symbol.kind !== 'lvar' && symbol.kind !== 'param') || symbol.line <= line);
			const deferGlobalConstant = scope.type === 'global' &&
				ownerPath.length > 0 && !name.includes('::') && /^[A-Z]/.test(name);
			if (!deferGlobalConstant) {
				const symbol = this.findLatestByKind(visible, name, visibleKinds, line);
				if (symbol) {
					return symbol;
				}
			}
			if (['method', 'class', 'module'].includes(scope.type)) {
				localVisible = false;
			}
			if (scope.type === 'method' && receiver !== 'self') {
				instanceMemberVisible = false;
			}
			if (scope.type === 'class' || scope.type === 'module') {
				memberVisible = false;
			}
		}

		const sharedKinds = this.kindsFor(name, true);
		const memberKinds = sharedKinds.filter(kind => kind === 'cvar');
		const receiverKinds = sharedKinds.filter(kind => kind === 'ivar');
		const member = receiverKinds.length > 0
			? this.findInstanceVariable(owner, name, this.variableReceiver(scopes, owner))
			: this.findInOwner(owner, name, memberKinds);
		if (member) {
			return member;
		}
		const ownerKinds = sharedKinds.filter(kind => kind !== 'ivar' && kind !== 'cvar');
		const tables = [
			[key, table],
			...[...this.tables].filter(([otherKey]) => otherKey !== key)
		] as [string, FileSymbolTable][];
		if (name.includes('::')) {
			for (const [, candidate] of tables) {
				const symbol = this.findQualifiedInTree(candidate.rootScope, name, ownerKinds);
				if (symbol) {
					return symbol;
				}
			}
			return undefined;
		}
		for (let length = ownerPath.length; length > 0; length--) {
			const path = ownerPath.slice(0, length);
			for (const [, candidate] of tables) {
				const symbol = this.findInNamespace(candidate.rootScope, name, ownerKinds, path);
				if (symbol) {
					return symbol;
				}
			}
		}
		for (const [, candidate] of tables) {
			const symbol = this.findLatestByKind(candidate.rootScope.symbols, name, ownerKinds);
			if (symbol) {
				return symbol;
			}
		}
		return undefined;
	}

	/**
	 * Returns candidate symbol kinds based on Ruby name syntax.
	 *
	 * @param shared Whether lookup occurs outside the immediate lexical chain.
	 */
	private kindsFor(name: string, shared = false): SymbolKind[] {
		if (name.startsWith('@@')) {
			return ['cvar'];
		}
		if (name.startsWith('@')) {
			return ['ivar'];
		}
		if (/^[A-Z]/.test(name)) {
			return ['constant', 'class', 'module', 'method'];
		}
		return shared ? ['method'] : ['lvar', 'param', 'method'];
	}

	/** Finds the latest symbol of an allowed kind and applies point-in-time type state. */
	private findLatestByKind(
		symbols: SymbolInfo[],
		name: string,
		kinds: SymbolKind[],
		line?: number
	): SymbolInfo | undefined {
		for (const kind of kinds) {
			const symbol = [...symbols].reverse().find(candidate => candidate.name === name && candidate.kind === kind);
			if (symbol) {
				return line === undefined ? symbol : symbolAtLine(symbol, line);
			}
		}
		return undefined;
	}

	/** Searches member variables in one class/module without crossing nested owners. */
	private findInOwner(scope: ScopeNode, name: string, kinds: SymbolKind[]): SymbolInfo | undefined {
		const direct = this.findLatestByKind(scope.symbols, name, kinds);
		if (direct) {
			return direct;
		}
		for (const child of scope.children) {
			if (child.type !== 'class' && child.type !== 'module') {
				const nested = this.findInOwner(child, name, kinds);
				if (nested) {
					return nested;
				}
			}
		}
		return undefined;
	}

	/** Searches instance variables only among methods with a compatible receiver. */
	private findInstanceVariable(owner: ScopeNode, name: string, receiver: string): SymbolInfo | undefined {
		if (receiver === 'self') {
			const direct = this.findLatestByKind(owner.symbols, name, ['ivar']);
			if (direct) {
				return direct;
			}
		}
		const visit = (scope: ScopeNode): SymbolInfo | undefined => {
			for (const child of scope.children) {
				if (child.type === 'class' || child.type === 'module') {
					continue;
				}
				if (child.type === 'method' && this.methodReceiver(child, owner) === receiver) {
					const direct = this.findLatestByKind(child.symbols, name, ['ivar']);
					if (direct) {
						return direct;
					}
				}
				const nested = visit(child);
				if (nested) {
					return nested;
				}
			}
			return undefined;
		};
		return visit(owner);
	}

	/** Returns the receiver category of the active lexical lookup scope. */
	private variableReceiver(scopes: ScopeNode[], owner: ScopeNode): string {
		const method = [...scopes].reverse().find(scope => scope.type === 'method');
		return method ? this.methodReceiver(method, owner) : 'self';
	}

	/** Classifies a method as instance-level or by its singleton receiver. */
	private methodReceiver(method: ScopeNode, owner: ScopeNode): string {
		const name = method.name ?? '';
		const dot = name.lastIndexOf('.');
		const separator = name.lastIndexOf('::');
		const index = Math.max(dot, separator);
		if (index < 0) {
			return 'instance';
		}
		const receiver = name.slice(0, index);
		return receiver === 'self' || receiver === owner.name ? 'self' : `receiver:${receiver}`;
	}

	/** Finds a shared symbol without crossing unrelated class or module namespaces. */
	private findInNamespace(
		scope: ScopeNode,
		name: string,
		kinds: SymbolKind[],
		ownerPath: string[]
	): SymbolInfo | undefined {
		if (/::|\./.test(name)) {
			return this.findQualifiedInTree(scope, name, kinds);
		}
		for (let length = ownerPath.length; length > 0; length--) {
			const matched = this.findNamespaceScope(scope, ownerPath.slice(0, length));
			if (matched) {
				const symbol = this.findLatestByKind(matched.symbols, name, kinds);
				if (symbol) {
					return symbol;
				}
			}
		}
		return undefined;
	}

	/** Recursively locates an exact qualified symbol, which is unambiguous by name. */
	private findQualifiedInTree(
		scope: ScopeNode,
		name: string,
		kinds: SymbolKind[],
		namespace: string[] = []
	): SymbolInfo | undefined {
		for (const kind of kinds) {
			const symbol = [...scope.symbols].reverse().find(candidate => {
				if (candidate.kind !== kind) {
					return false;
				}
				const qualifiedName = candidate.name.includes('::')
					? candidate.name
					: [...namespace, candidate.name].join('::');
				return candidate.name === name || qualifiedName === name;
			});
			if (symbol) {
				return symbol;
			}
		}
		for (const child of scope.children) {
			if (child.type !== 'class' && child.type !== 'module') {
				continue;
			}
			const nested = this.findQualifiedInTree(
				child,
				name,
				kinds,
				this.childNamespace(namespace, child.name)
			);
			if (nested) {
				return nested;
			}
		}
		return undefined;
	}

	/** Resolves the class/module path for the active lexical scope. */
	private namespacePath(scopes: ScopeNode[]): string[] {
		const parts: string[] = [];
		for (const scope of scopes) {
			if ((scope.type === 'class' || scope.type === 'module') && scope.name && !scope.name.startsWith('<<')) {
				const names = scope.name.split('::');
				if (names.length > 1) {
					parts.splice(0, parts.length, ...names);
				} else {
					parts.push(...names);
				}
			}
		}
		return parts;
	}

	/** Finds a class/module scope matching an exact namespace path. */
	private findNamespaceScope(root: ScopeNode, path: string[]): ScopeNode | undefined {
		const find = (scope: ScopeNode, prefix: string[]): ScopeNode | undefined => {
			for (const child of scope.children) {
				if (child.type !== 'class' && child.type !== 'module') {
					continue;
				}
				const candidate = this.childNamespace(prefix, child.name);
				if (candidate.length === path.length && candidate.every((part, index) => part === path[index])) {
					return child;
				}
				const nested = find(child, candidate);
				if (nested) {
					return nested;
				}
			}
			return undefined;
		};
		return find(root, []);
	}

	/** Builds a child namespace while preserving qualified and repeated components. */
	private childNamespace(prefix: string[], name: string | undefined): string[] {
		const names = name?.split('::') ?? [];
		return names.length > 1 ? names : [...prefix, ...names];
	}

	/** Debounces an update for an opened Ruby or HTML document. */
	private scheduleDocument(document: vscode.TextDocument): void {
		if (!indexableDocument(document) || this.disposed) {
			return;
		}
		this.schedule(fileKey(document.uri.fsPath), document.uri, true);
	}

	/** Debounces a filesystem update for an indexable URI. */
	private scheduleUri(uri: vscode.Uri): void {
		if (uri.scheme !== 'file' || !['.rb', '.html'].includes(extensionOf(uri.fsPath)) || this.disposed) {
			return;
		}
		this.schedule(fileKey(uri.fsPath), uri, false);
	}

	/** Schedules each indexable URI in a filesystem event batch. */
	private scheduleUris(uris: readonly vscode.Uri[]): void {
		for (const uri of uris) {
			this.scheduleUri(uri);
		}
	}

	/**
	 * Replaces a pending update and assigns a generation to the new work.
	 *
	 * @param preferDocument Whether open unsaved document contents take priority.
	 */
	private schedule(key: string, uri: vscode.Uri, preferDocument: boolean): void {
		const existing = this.pending.get(key);
		if (existing) {
			clearTimeout(existing);
		}
		const generation = this.nextGeneration(key);
		this.pending.set(key, setTimeout(() => {
			this.pending.delete(key);
			const document = preferDocument
				? vscode.workspace.textDocuments.find(item => item.uri.toString() === uri.toString())
				: undefined;
			void (document ? this.updateDocument(document, generation) : this.updateFile(uri, generation))
				.catch(error => console.warn(`Failed to update Ruby index for "${uri.fsPath}":`, error));
		}, UPDATE_DELAY_MS));
	}

	/** Parses and atomically caches the latest contents of an open document. */
	private async updateDocument(
		document: vscode.TextDocument,
		generation = this.nextGeneration(fileKey(document.uri.fsPath))
	): Promise<void> {
		if (!indexableDocument(document) || this.disposed) {
			return;
		}
		const table = extensionOf(document.uri.fsPath) === '.html'
			? await analyzeHtmlRubySource(document.uri.fsPath, document.getText())
			: await analyzeRubySource(document.uri.fsPath, document.getText());
		const key = fileKey(document.uri.fsPath);
		if (!this.disposed && this.generations.get(key) === generation) {
			this.tables.set(key, table);
		}
	}

	/** Reads, parses, and atomically caches a closed file or open document. */
	private async updateFile(
		uri: vscode.Uri,
		generation = this.nextGeneration(fileKey(uri.fsPath))
	): Promise<void> {
		if (uri.scheme !== 'file' || this.disposed || !['.rb', '.html'].includes(extensionOf(uri.fsPath))) {
			return;
		}
		const key = fileKey(uri.fsPath);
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
		const table = extensionOf(uri.fsPath) === '.html'
			? await analyzeHtmlRubySource(uri.fsPath, Buffer.from(bytes).toString('utf8'))
			: await analyzeRubySource(uri.fsPath, Buffer.from(bytes).toString('utf8'));
		if (!this.disposed && this.generations.get(key) === generation) {
			this.tables.set(key, table);
		}
	}

	/** Invalidates unsaved HTML/Ruby state and reloads the persisted file. */
	private documentClosed(document: vscode.TextDocument): void {
		if (!indexableDocument(document)) {
			return;
		}
		this.remove(document.uri.fsPath);
		void this.updateFile(document.uri)
			.catch(error => console.warn(`Failed to reload Ruby index for "${document.uri.fsPath}":`, error));
	}

	/** Removes a file from the cache and invalidates pending or in-flight updates. */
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

	/** Invalidates every cached and pending file below a removed workspace folder. */
	private removeFolder(folder: vscode.WorkspaceFolder): void {
		const root = fileKey(folder.uri.fsPath);
		const keys = new Set([...this.tables.keys(), ...this.pending.keys(), ...this.generations.keys()]);
		for (const key of keys) {
			if (key === root || key.startsWith(`${root}${path.sep}`)) {
				this.remove(key);
			}
		}
	}

	/** Indexes all eligible files below one newly added workspace folder. */
	private async indexFolder(folder: vscode.WorkspaceFolder): Promise<void> {
		const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.{rb,html}'));
		await Promise.all(uris.map(uri => this.updateFile(uri)));
	}

	/** Advances the update generation for a normalized file key. */
	private nextGeneration(key: string): number {
		const generation = (this.generations.get(key) ?? 0) + 1;
		this.generations.set(key, generation);
		return generation;
	}

	/** Disposes event subscriptions, pending timers, and cached symbol tables. */
	dispose(): void {
		this.disposed = true;
		for (const timer of this.pending.values()) {
			clearTimeout(timer);
		}
		this.pending.clear();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
		this.tables.clear();
	}
}
