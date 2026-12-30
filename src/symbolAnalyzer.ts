import { rubyScriptRanges } from './htmlRubyScanner';
import { getPrismParser, LineMap } from './prismLoader';

/** Symbol categories exposed by the syntax analysis API. */
export type SymbolKind = 'class' | 'module' | 'method' | 'ivar' | 'cvar' | 'lvar' | 'constant' | 'param';

/** Metadata extracted for a Ruby definition or assignment. */
export interface SymbolInfo {
	/** Ruby name, including a qualified receiver for singleton methods when available. */
	name: string;
	/** Semantic category of the symbol. */
	kind: SymbolKind;
	/** One-based source line of the first definition. */
	line: number;
	/** Zero-based UTF-16 source column of the definition. */
	column: number;
	/** Best-effort inferred Ruby type at the latest analyzed assignment. */
	inferredType?: string;
	/** Qualified superclass name for a class symbol. */
	superClass?: string;
	/** Parameter names declared by a method. */
	params?: string[];
	/** Contiguous comment body immediately preceding the definition. */
	rawComment?: string;
}

/** Lexical scope and the declarations owned directly by that scope. */
export interface ScopeNode {
	/** Ruby construct represented by the scope. */
	type: 'global' | 'class' | 'module' | 'method' | 'block';
	/** Qualified class, module, or method name when applicable. */
	name?: string;
	/** Inclusive one-based starting line. */
	startLine: number;
	/** Inclusive one-based ending line. */
	endLine: number;
	/** Symbols defined directly in this scope. */
	symbols: SymbolInfo[];
	/** Nested lexical scopes in source order. */
	children: ScopeNode[];
}

/** Analysis result for one Ruby file or HTML file containing Ruby scripts. */
export interface FileSymbolTable {
	/** File path supplied by the caller. */
	filePath: string;
	/** Global scope containing all extracted definitions. */
	rootScope: ScopeNode;
}

/** Minimum location shape shared by Prism AST nodes and comments. */
interface AstLocation {
	/** UTF-8 byte offset from the start of the source. */
	startOffset: number;
	/** Length in UTF-8 bytes. */
	length: number;
	/** Computes the exclusive end offset. */
	endOffset(): number;
}

/** Structural subset of Prism AST nodes used by the analyzer. */
interface AstNode {
	/** Source location of the node. */
	location: AstLocation;
	/** Returns direct child nodes, excluding null entries. */
	compactChildNodes(): AstNode[];
	/** Runtime constructor used to identify the Prism node kind. */
	constructor: { name: string };
	/** Prism-specific node properties. */
	[key: string]: unknown;
}

/** Structural subset of a Prism comment. */
interface AstComment {
	/** UTF-8 byte location of the comment. */
	location: AstLocation;
}

/** Assignment whose type requires deferred method-return resolution. */
interface PendingType {
	/** Symbol receiving the inferred type. */
	symbol: SymbolInfo;
	/** Assignment value to analyze. */
	value: AstNode;
	/** Lexical scopes active at the assignment. */
	scopes: ScopeNode[];
	/** One-based assignment line used for point-in-time lookup. */
	line: number;
}

/** Documented return type associated with a method definition. */
interface MethodReturn {
	/** Scope in which the method was declared. */
	owner: ScopeNode;
	/** Unqualified method name used at call sites. */
	name: string;
	/** YARD return type text. */
	type: string;
}

/** Inferred type state captured at one assignment line. */
interface SymbolVersion {
	/** One-based assignment line. */
	line: number;
	/** Type inferred for that assignment, if any. */
	inferredType?: string;
}

/** Type history retained without exposing internal fields on public symbols. */
const symbolVersions = new WeakMap<SymbolInfo, SymbolVersion[]>();

/**
 * Returns a symbol view whose inferred type reflects assignments visible at a
 * specific source line.
 *
 * @param symbol Aggregated symbol containing its first definition location.
 * @param line One-based query line.
 * @returns The original symbol or a copy with the applicable historical type.
 */
export function symbolAtLine(symbol: SymbolInfo, line: number): SymbolInfo {
	const version = symbolVersions.get(symbol)?.filter(item => item.line <= line).at(-1);
	if (!version || version.inferredType === symbol.inferredType) {
		return symbol;
	}
	return { ...symbol, inferredType: version.inferredType };
}

/** YARD return-tag pattern used for basic inter-method type propagation. */
const METHOD_RETURN = /(?:^|\n)\s*@return\s+\[([^\]]+)\]/;
/** Prism nodes that assign directly to local variables. */
const LOCAL_WRITE_KINDS = new Set([
	'LocalVariableWriteNode',
	'LocalVariableAndWriteNode',
	'LocalVariableOrWriteNode',
	'LocalVariableOperatorWriteNode'
]);
/** Prism nodes that assign directly to instance variables. */
const INSTANCE_WRITE_KINDS = new Set([
	'InstanceVariableWriteNode',
	'InstanceVariableAndWriteNode',
	'InstanceVariableOrWriteNode',
	'InstanceVariableOperatorWriteNode'
]);
/** Prism nodes that assign directly to class variables. */
const CLASS_WRITE_KINDS = new Set([
	'ClassVariableWriteNode',
	'ClassVariableAndWriteNode',
	'ClassVariableOrWriteNode',
	'ClassVariableOperatorWriteNode'
]);
/** Prism nodes that assign directly to simple constants. */
const CONSTANT_WRITE_KINDS = new Set([
	'ConstantWriteNode',
	'ConstantAndWriteNode',
	'ConstantOrWriteNode',
	'ConstantOperatorWriteNode'
]);

/** Returns whether an unknown value has the structural shape of a Prism node. */
function isNode(value: unknown): value is AstNode {
	return typeof value === 'object' && value !== null &&
		typeof (value as AstNode).compactChildNodes === 'function' &&
		typeof (value as AstNode).location === 'object';
}

/** Returns the generated Prism class name for an AST node. */
function nodeKind(node: AstNode): string {
	return node.constructor.name;
}

/** Reads a Prism node-valued property. */
function nodeAt(node: AstNode, key: string): AstNode | undefined {
	const value = node[key];
	return isNode(value) ? value : undefined;
}

/** Reads a location-valued property from a Prism node. */
function locationAt(node: AstNode, key: string): AstLocation | undefined {
	const value = node[key] as Partial<AstLocation> | undefined;
	return value && typeof value.startOffset === 'number' && typeof value.length === 'number'
		? value as AstLocation
		: undefined;
}

/** Reads a string-valued property from a Prism node. */
function stringAt(node: AstNode, key: string): string | undefined {
	const value = node[key];
	return typeof value === 'string' ? value : undefined;
}

/** Reads a number-valued property from a Prism node. */
function numberAt(node: AstNode, key: string): number | undefined {
	const value = node[key];
	return typeof value === 'number' ? value : undefined;
}

/** Reads and filters an array-valued Prism child property. */
function nodeArrayAt(node: AstNode, key: string): AstNode[] {
	const value = node[key];
	return Array.isArray(value) ? value.filter(isNode) : [];
}

/** Computes the inclusive final line covered by a byte location. */
function endLine(lineMap: LineMap, location: AstLocation): number {
	const endOffset = location.startOffset + location.length;
	return lineMap.lineAt(endOffset > location.startOffset ? endOffset - 1 : endOffset);
}

/** Resolves a constant read or constant path into its qualified Ruby name. */
function constantName(node: AstNode | undefined): string | undefined {
	if (!node) {
		return undefined;
	}
	const kind = nodeKind(node);
	if (kind === 'ConstantReadNode') {
		return stringAt(node, 'name');
	}
	if (kind === 'ConstantPathNode' || kind === 'ConstantPathTargetNode') {
		const parent = constantName(nodeAt(node, 'parent'));
		const name = stringAt(node, 'name');
		return name ? parent ? `${parent}::${name}` : name : parent;
	}
	return undefined;
}

/** Resolves the receiver name used by a singleton method definition. */
function receiverName(node: AstNode | undefined): string | undefined {
	if (!node) {
		return undefined;
	}
	return nodeKind(node) === 'SelfNode' ? 'self' : constantName(node);
}

/** Stateful AST visitor that builds scopes, symbols, comments, and inferred types. */
class PrismAnalyzer {
	/** Stack of lexical scopes currently being visited. */
	private readonly scopes: ScopeNode[];
	/** Comment bodies indexed by their one-based source line. */
	private readonly commentsByLine = new Map<number, string>();
	/** Types that must be resolved after all method comments are known. */
	private readonly pendingTypes: PendingType[] = [];
	/** Documented method return types collected during traversal. */
	private readonly methodReturns: MethodReturn[] = [];

	/**
	 * Creates an analyzer for one source and its Prism comment locations.
	 *
	 * @param lineMap UTF-8 byte-to-position mapping for the source.
	 * @param comments Comments returned by Prism.
	 */
	constructor(
		private readonly lineMap: LineMap,
		comments: AstComment[]
	) {
		this.scopes = [];
		for (const comment of comments) {
			const start = comment.location.startOffset;
			const line = lineMap.lineAt(start);
			const prefix = lineMap.slice(lineMap.lineStartByteOffset(line), start);
			if (prefix.trim()) {
				continue;
			}
			const text = lineMap.slice(start, start + comment.location.length);
			if (/^\s*#/.test(text)) {
				this.commentsByLine.set(line, text.replace(/^\s*# ?/, ''));
			}
		}
	}

	/**
	 * Visits a Prism program and finalizes deferred type inference.
	 *
	 * @param program Prism `ProgramNode` or a structurally compatible root node.
	 * @returns The completed global scope.
	 */
	analyze(program: AstNode): ScopeNode {
		const root: ScopeNode = {
			type: 'global',
			startLine: 1,
			endLine: this.lineMap.lineCount(),
			symbols: [],
			children: []
		};
		this.scopes.push(root);
		this.visit(program);
		this.scopes.pop();
		for (const pending of this.pendingTypes) {
			const inferredType = this.inferType(pending.value, pending.scopes);
			if (inferredType) {
				this.recordVersion(pending.symbol, pending.line, inferredType);
			}
		}
		return root;
	}

	/** Dispatches one AST node while preserving lexical scope boundaries. */
	private visit(node: AstNode): void {
		switch (nodeKind(node)) {
			case 'ClassNode':
				this.visitNamedScope(node, 'class');
				return;
			case 'ModuleNode':
				this.visitNamedScope(node, 'module');
				return;
			case 'DefNode':
				this.visitMethod(node);
				return;
			case 'LambdaNode':
			case 'BlockNode':
				this.visitBlock(node);
				return;
			default:
				if (!this.visitAssignment(node)) {
					this.visitChildren(node);
				}
				return;
		}
	}

	/** Visits a class or module node and records both its symbol and child scope. */
	private visitNamedScope(node: AstNode, type: 'class' | 'module'): void {
		const constantPath = nodeAt(node, 'constantPath');
		const name = constantName(constantPath) ?? stringAt(node, 'name') ?? '';
		const location = locationAt(node, 'classKeywordLoc') ?? locationAt(node, 'moduleKeywordLoc') ?? node.location;
		const symbol: SymbolInfo = {
			name,
			kind: type,
			...this.position(constantPath?.location ?? location),
			rawComment: this.rawComment(location)
		};
		if (type === 'class') {
			const superClass = constantName(nodeAt(node, 'superclass'));
			if (superClass) {
				symbol.superClass = superClass;
			}
		}
		this.currentScope().symbols.push(symbol);

		const scope = this.createScope(type, name, node);
		this.scopes.push(scope);
		const body = nodeAt(node, 'body');
		if (body) {
			this.visit(body);
		}
		this.scopes.pop();
	}

	/** Records a method symbol, parameters, documented return type, and method scope. */
	private visitMethod(node: AstNode): void {
		const astName = stringAt(node, 'name') ?? '';
		const receiver = receiverName(nodeAt(node, 'receiver'));
		const operatorLocation = locationAt(node, 'operatorLoc');
		const operator = operatorLocation
			? this.lineMap.slice(operatorLocation.startOffset, operatorLocation.startOffset + operatorLocation.length)
			: '.';
		const qualifiedName = receiver ? `${receiver}${operator}${astName}` : astName;
		const header = this.lineMap.slice(
			node.location.startOffset,
			node.location.startOffset + node.location.length
		);
		const sourceName = /^\s*def\s+([^\s(;]+)/.exec(header)?.[1];
		const definitionName = sourceName ?? (receiver ? qualifiedName : astName);
		const name = definitionName.split(/::|\./).pop() ?? astName;
		const nameLocation = locationAt(node, 'nameLoc') ?? locationAt(node, 'defKeywordLoc') ?? node.location;
		const rawComment = this.rawComment(locationAt(node, 'defKeywordLoc') ?? node.location);
		const params = this.parameters(nodeAt(node, 'parameters'));
		const symbol: SymbolInfo = {
			name: definitionName,
			kind: 'method',
			...this.position(nameLocation),
			params: params.map(parameter => parameter.name),
			rawComment
		};
		const owner = this.currentScope();
		owner.symbols.push(symbol);
		const returnMatch = rawComment && METHOD_RETURN.exec(rawComment);
		if (returnMatch) {
			this.methodReturns.push({ owner, name, type: returnMatch[1].trim() });
		}

		const scope = this.createScope('method', definitionName, node);
		for (const parameter of params) {
			scope.symbols.push(parameter);
		}
		this.scopes.push(scope);
		const body = nodeAt(node, 'body');
		if (body) {
			this.visit(body);
		}
		this.scopes.pop();
	}

	/** Creates a block scope and records its block parameters. */
	private visitBlock(node: AstNode): void {
		const scope = this.createScope('block', undefined, node);
		const params = this.parameters(nodeAt(node, 'parameters'));
		scope.symbols.push(...params);
		this.scopes.push(scope);
		const body = nodeAt(node, 'body');
		if (body) {
			this.visit(body);
		}
		this.scopes.pop();
	}

	/**
	 * Extracts a supported assignment node.
	 *
	 * @returns `true` when the node was handled as an assignment.
	 */
	private visitAssignment(node: AstNode): boolean {
		const kind = nodeKind(node);
		let symbolKind: SymbolKind | undefined;
		let name: string | undefined;
		let definitionLocation = locationAt(node, 'nameLoc') ?? node.location;
		let targetScope = this.currentScope();
		let rawComment: string | undefined;

		if (LOCAL_WRITE_KINDS.has(kind)) {
			symbolKind = 'lvar';
			name = stringAt(node, 'name');
			targetScope = this.localScope(numberAt(node, 'depth') ?? 0);
		} else if (INSTANCE_WRITE_KINDS.has(kind)) {
			symbolKind = 'ivar';
			name = stringAt(node, 'name');
			targetScope = this.instanceVariableOwner();
		} else if (CLASS_WRITE_KINDS.has(kind)) {
			symbolKind = 'cvar';
			name = stringAt(node, 'name');
			targetScope = this.variableOwner();
		} else if (CONSTANT_WRITE_KINDS.has(kind)) {
			symbolKind = 'constant';
			name = stringAt(node, 'name');
			rawComment = this.rawComment(node.location);
		} else if (kind === 'ConstantPathWriteNode') {
			symbolKind = 'constant';
			name = constantName(nodeAt(node, 'target'));
			definitionLocation = nodeAt(node, 'target')?.location ?? node.location;
			rawComment = this.rawComment(node.location);
		} else if (kind === 'LocalVariableTargetNode') {
			symbolKind = 'lvar';
			name = stringAt(node, 'name');
			targetScope = this.localScope(numberAt(node, 'depth') ?? 0);
		} else if (kind === 'InstanceVariableTargetNode') {
			symbolKind = 'ivar';
			name = stringAt(node, 'name');
			targetScope = this.instanceVariableOwner();
		} else if (kind === 'ClassVariableTargetNode') {
			symbolKind = 'cvar';
			name = stringAt(node, 'name');
			targetScope = this.variableOwner();
		} else if (kind === 'ConstantTargetNode') {
			symbolKind = 'constant';
			name = stringAt(node, 'name');
			rawComment = this.rawComment(node.location);
		} else if (kind === 'ConstantPathTargetNode') {
			symbolKind = 'constant';
			name = constantName(node);
			rawComment = this.rawComment(node.location);
		}

		if (!symbolKind || !name) {
			return false;
		}
		const value = nodeAt(node, 'value');
		const symbolLine = this.lineMap.lineAt(definitionLocation.startOffset);
		const symbol = this.addSymbol(targetScope, {
			name,
			kind: symbolKind,
			...this.position(definitionLocation),
			rawComment
		});
		this.recordVersion(symbol, symbolLine, undefined);
		if (value) {
			const directType = this.inferDirectType(value);
			if (directType) {
				this.recordVersion(symbol, symbolLine, directType);
			} else {
				this.pendingTypes.push({ symbol, value, scopes: [...this.scopes], line: symbolLine });
			}
		}
		this.visitChildren(node);
		return true;
	}

	/** Recursively visits all direct children of an ordinary AST node. */
	private visitChildren(node: AstNode): void {
		for (const child of node.compactChildNodes()) {
			this.visit(child);
		}
	}

	/** Creates and attaches a nested scope for a Prism node. */
	private createScope(type: ScopeNode['type'], name: string | undefined, node: AstNode): ScopeNode {
		const scope: ScopeNode = {
			type,
			name,
			startLine: this.lineMap.lineAt(node.location.startOffset),
			endLine: endLine(this.lineMap, node.location),
			symbols: [],
			children: []
		};
		this.currentScope().children.push(scope);
		return scope;
	}

	/** Extracts method or block parameters in their source order. */
	private parameters(node: AstNode | undefined): SymbolInfo[] {
		if (!node) {
			return [];
		}
		if (nodeKind(node) === 'BlockParametersNode') {
			const nested = this.parameters(nodeAt(node, 'parameters'));
			const locals = nodeArrayAt(node, 'locals').map(child => this.parameter(child));
			return [...nested, ...locals.filter((item): item is SymbolInfo => item !== undefined)];
		}
		const kind = nodeKind(node);
		if (kind !== 'ParametersNode') {
			const parameter = this.parameter(node);
			return parameter ? [parameter] : [];
		}
		const candidates = [
			...nodeArrayAt(node, 'requireds'),
			...nodeArrayAt(node, 'optionals'),
			...nodeArrayAt(node, 'posts'),
			...nodeArrayAt(node, 'keywords')
		];
		const rest = nodeAt(node, 'rest');
		const keywordRest = nodeAt(node, 'keywordRest');
		const block = nodeAt(node, 'block');
		if (rest) {
			candidates.push(rest);
		}
		if (keywordRest) {
			candidates.push(keywordRest);
		}
		if (block) {
			candidates.push(block);
		}
		return candidates
			.sort((left, right) => left.location.startOffset - right.location.startOffset)
			.map(child => this.parameter(child))
			.filter((item): item is SymbolInfo => item !== undefined);
	}

	/** Converts a Prism parameter node into a parameter symbol. */
	private parameter(node: AstNode): SymbolInfo | undefined {
		const name = stringAt(node, 'name');
		const location = locationAt(node, 'nameLoc') ?? node.location;
		if (!name) {
			return undefined;
		}
		return { name, kind: 'param', ...this.position(location) };
	}

	/** Adds the first definition of a symbol or reuses its existing entry. */
	private addSymbol(scope: ScopeNode, symbol: SymbolInfo): SymbolInfo {
		const existing = scope.symbols.find(candidate => candidate.name === symbol.name && candidate.kind === symbol.kind);
		if (existing) {
			if (symbol.inferredType && !existing.inferredType) {
				existing.inferredType = symbol.inferredType;
			}
			return existing;
		}
		scope.symbols.push(symbol);
		return symbol;
	}

	/** Records or updates the inferred type applicable from an assignment line. */
	private recordVersion(symbol: SymbolInfo, line: number, inferredType: string | undefined): void {
		const versions = symbolVersions.get(symbol) ?? [];
		const current = versions.find(version => version.line === line);
		if (current) {
			current.inferredType = inferredType;
		} else {
			versions.push({ line, inferredType });
			versions.sort((left, right) => left.line - right.line);
		}
		symbolVersions.set(symbol, versions);
		const latestType = versions.at(-1)?.inferredType;
		if (latestType === undefined) {
			delete symbol.inferredType;
		} else {
			symbol.inferredType = latestType;
		}
	}

	/** Infers types that can be determined directly from one AST value node. */
	private inferDirectType(node: AstNode): string | undefined {
		switch (nodeKind(node)) {
			case 'IntegerNode':
				return 'Integer';
			case 'FloatNode':
				return 'Float';
			case 'StringNode':
			case 'InterpolatedStringNode':
				return 'String';
			case 'SymbolNode':
			case 'InterpolatedSymbolNode':
				return 'Symbol';
			case 'ArrayNode':
				return 'Array';
			case 'HashNode':
			case 'KeywordHashNode':
				return 'Hash';
			case 'TrueNode':
			case 'FalseNode':
				return 'Boolean';
			case 'CallNode':
				if (stringAt(node, 'name') === 'new') {
					return constantName(nodeAt(node, 'receiver'));
				}
				return undefined;
			default:
				return undefined;
		}
	}

	/** Infers an assignment type, including documented method return types. */
	private inferType(node: AstNode, scopes: ScopeNode[]): string | undefined {
		const direct = this.inferDirectType(node);
		if (direct || nodeKind(node) !== 'CallNode') {
			return direct;
		}
		const receiver = nodeAt(node, 'receiver');
		if (receiver && nodeKind(receiver) !== 'SelfNode') {
			return undefined;
		}
		const name = stringAt(node, 'name');
		if (!name) {
			return undefined;
		}
		for (const scope of [...scopes].reverse()) {
			const method = this.methodReturns.find(candidate => candidate.owner === scope && candidate.name === name);
			if (method) {
				return method.type;
			}
		}
		return undefined;
	}

	/** Resolves the scope owning a local write according to Prism's depth field. */
	private localScope(depth: number): ScopeNode {
		let remaining = depth;
		for (let index = this.scopes.length - 1; index >= 0; index--) {
			const scope = this.scopes[index];
			if (scope.type === 'block' || scope.type === 'method' || scope.type === 'global' || scope.type === 'class' || scope.type === 'module') {
				if (remaining-- === 0) {
					return scope;
				}
				if (scope.type !== 'block') {
					break;
				}
			}
		}
		return this.currentScope();
	}

	/** Returns the innermost class or module that owns instance/class variables. */
	private variableOwner(): ScopeNode {
		return [...this.scopes].reverse().find(scope => scope.type === 'class' || scope.type === 'module') ?? this.scopes[0];
	}

	/** Keeps class-object and ordinary instance receiver variables in separate scopes. */
	private instanceVariableOwner(): ScopeNode {
		const method = [...this.scopes].reverse().find(scope => scope.type === 'method');
		return method ?? this.variableOwner();
	}

	/** Collects comment lines immediately preceding a definition without gaps. */
	private rawComment(location: AstLocation): string | undefined {
		const lines: string[] = [];
		let line = this.lineMap.lineAt(location.startOffset) - 1;
		while (line >= 1) {
			const comment = this.commentsByLine.get(line);
			if (comment === undefined) {
				break;
			}
			lines.unshift(comment);
			line--;
		}
		return lines.length > 0 ? lines.join('\n') : undefined;
	}

	/** Converts a Prism location into the public line and column representation. */
	private position(location: AstLocation): { line: number; column: number } {
		return this.lineMap.positionAt(location.startOffset);
	}

	/** Returns the current innermost lexical scope. */
	private currentScope(): ScopeNode {
		return this.scopes[this.scopes.length - 1];
	}
}

/**
 * Parses Ruby source with Prism and returns its scope and symbol tree.
 *
 * Prism errors are intentionally tolerated so partial ASTs from incomplete
 * editor input can still be indexed.
 *
 * @param filePath Path to associate with the returned symbol table.
 * @param source Ruby source text encoded as UTF-8 for Prism.
 */
export async function analyzeRubySource(filePath: string, source: string): Promise<FileSymbolTable> {
	const parser = await getPrismParser();
	const bytes = Buffer.from(source, 'utf8');
	const result = parser(bytes);
	const lineMap = new LineMap(source);
	const analyzer = new PrismAnalyzer(
		lineMap,
		result.comments as unknown as AstComment[]
	);
	return {
		filePath,
		rootScope: analyzer.analyze(result.value as unknown as AstNode)
	};
}

/**
 * Parses every Ruby script block and remaps its locations into HTML file lines.
 *
 * @param filePath Path of the HTML file.
 * @param html Complete HTML source containing zero or more Ruby script blocks.
 */
export async function analyzeHtmlRubySource(filePath: string, html: string): Promise<FileSymbolTable> {
	const root: ScopeNode = {
		type: 'global',
		startLine: 1,
		endLine: new LineMap(html).lineCount(),
		symbols: [],
		children: []
	};
	const htmlLineMap = new LineMap(html);
	const ranges = rubyScriptRanges(html);
	const tables = await Promise.all(ranges.map(range =>
		analyzeRubySource(filePath, html.slice(range.start, range.end))
	));

	for (let index = 0; index < ranges.length; index++) {
		const range = ranges[index];
		const prefixByteLength = Buffer.byteLength(html.slice(0, range.start), 'utf8');
		const start = htmlLineMap.positionAt(prefixByteLength);
		const tableRoot = tables[index].rootScope;
		shiftScope(tableRoot, start.line - 1, start.column);
		root.symbols.push(...tableRoot.symbols);
		root.children.push(...tableRoot.children);
	}
	return { filePath, rootScope: root };
}

/** Recursively remaps an embedded-Ruby tree into its surrounding HTML source. */
function shiftScope(scope: ScopeNode, lineOffset: number, firstLineColumnOffset: number): void {
	scope.startLine += lineOffset;
	scope.endLine += lineOffset;
	for (const symbol of scope.symbols) {
		const symbolStartsOnFirstLine = symbol.line === 1;
		symbol.line += lineOffset;
		if (symbolStartsOnFirstLine) {
			symbol.column += firstLineColumnOffset;
		}
		for (const version of symbolVersions.get(symbol) ?? []) {
			version.line += lineOffset;
		}
	}
	for (const child of scope.children) {
		shiftScope(child, lineOffset, firstLineColumnOffset);
	}
}
