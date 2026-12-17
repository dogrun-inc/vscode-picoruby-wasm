import { rubyScriptRanges } from './htmlRubyScanner';

/** Kinds of Ruby definitions and assignments retained by the analyzer. */
export type SymbolKind = 'class' | 'module' | 'method' | 'ivar' | 'cvar' | 'lvar' | 'constant' | 'param';

/** Describes one symbol and the optional metadata derived from its definition. */
export interface SymbolInfo {
	/** Ruby symbol name, including namespace separators where applicable. */
	name: string;
	/** Semantic category of the definition. */
	kind: SymbolKind;
	/** One-based source line containing the definition. */
	line: number;
	/** Zero-based source column containing the definition. */
	column: number;
	/** Best-effort Ruby type inferred from an assignment or documented return. */
	inferredType?: string;
	/** Qualified superclass name for a class definition. */
	superClass?: string;
	/** Parameter names for a method definition. */
	params?: string[];
	/** Contiguous comment text immediately preceding the definition. */
	rawComment?: string;
}

/** Represents a lexical scope and the symbols declared directly within it. */
export interface ScopeNode {
	/** Ruby construct that created this scope. */
	type: 'global' | 'class' | 'module' | 'method' | 'block';
	/** Name of the class, module, or method when applicable. */
	name?: string;
	/** One-based line where the scope begins. */
	startLine: number;
	/** One-based line where the scope ends, or the final source line if unclosed. */
	endLine: number;
	/** Symbols declared directly in this scope. */
	symbols: SymbolInfo[];
	/** Lexically nested scopes in source order. */
	children: ScopeNode[];
}

/** Complete symbol and scope analysis for one Ruby or embedded-Ruby source. */
export interface FileSymbolTable {
	/** Source path supplied by the caller. */
	filePath: string;
	/** Global scope containing all top-level definitions. */
	rootScope: ScopeNode;
}

type TokenKind = 'identifier' | 'constant' | 'variable' | 'number' | 'string' | 'symbol' | 'comment' | 'operator' | 'newline';

interface Token {
	/** Coarse lexical category used by the parser. */
	kind: TokenKind;
	/** Original token text, or a single normalized newline. */
	value: string;
	/** One-based source line. */
	line: number;
	/** Zero-based source column. */
	column: number;
}

/** Tracks one open Ruby construct while the token stream is scanned. */
interface ScopeFrame {
	/** Scope receiving declarations while this frame is active. */
	scope: ScopeNode;
	/** Token that closes this frame. */
	closer: 'end' | 'brace';
	/** Whether the frame introduced a distinct lexical scope. */
	createsScope: boolean;
	/** Opening line, used to distinguish control-structure `do` blocks. */
	openedOnLine: number;
}

/** Ruby control structures that consume `end` without creating a local scope. */
const CONTROL_KEYWORDS = new Set(['if', 'unless', 'while', 'until', 'for', 'begin', 'case']);
/** Keywords whose following token starts an expression that may be a regexp. */
const REGEXP_EXPRESSION_KEYWORDS = new Set(['if', 'unless', 'when', 'while', 'until', 'case']);
/** Extracts the first documented YARD return type from a comment block. */
const METHOD_RETURNS = /(?:^|\n)\s*@return\s+\[([^\]]+)\]/;

/** Returns whether a character can begin a Ruby identifier. */
function isIdentifierStart(character: string | undefined): boolean {
	return character !== undefined && /[A-Za-z_]/.test(character);
}

/** Returns whether a character can continue a Ruby identifier. */
function isIdentifierPart(character: string | undefined): boolean {
	return character !== undefined && /[A-Za-z0-9_]/.test(character);
}

/**
 * Determines whether `/` starts a regular expression rather than division.
 *
 * This deliberately implements a small lexical heuristic because the analyzer
 * does not require a full Ruby grammar.
 */
function regexCanStart(previous: Token | undefined): boolean {
	if (!previous || previous.kind === 'newline' || previous.kind === 'operator' && ![')', ']', '}'].includes(previous.value)) {
		return true;
	}
	return previous.kind === 'identifier' &&
		(REGEXP_EXPRESSION_KEYWORDS.has(previous.value) || ['return', 'break', 'next', 'raise'].includes(previous.value));
}

/**
 * Mutable cursor shared by the string-scanning helpers.
 *
 * The cursor is updated in place so each helper can advance the same source
 * offset while preserving one-based line and zero-based column tracking.
 */
interface LexPosition {
	/** Next source character offset to inspect. */
	index: number;
	/** One-based line containing `index`. */
	line: number;
	/** Zero-based column of `index`. */
	column: number;
}

/**
 * Parsed metadata for one heredoc opener on a Ruby source line.
 *
 * One opener is queued per terminator and consumed in source order after the
 * opening line's newline has been processed.
 */
interface HeredocOpener {
	/** Terminator text without optional opening and closing quote characters. */
	terminator: string;
	/** Whether leading spaces and tabs are permitted before the terminator. */
	allowIndent: boolean;
	/** Next source offset after the complete opener expression. */
	end: number;
	/** Zero-based source column immediately after the opener expression. */
	endColumn: number;
}

/**
 * Advances the cursor over one LF or CRLF sequence.
 *
 * @param source Source whose newline sequence is being consumed.
 * @param position Mutated to the first character, line, and column after the newline.
 */
function advanceLine(source: string, position: LexPosition): void {
	position.index += source[position.index] === '\r' && source[position.index + 1] === '\n' ? 2 : 1;
	position.line++;
	position.column = 0;
}

/**
 * Advances the cursor over a backslash and the character it escapes.
 *
 * If the escaped character is an LF or CRLF newline, `line` is incremented and
 * `column` is reset. Otherwise, `index` and `column` advance by two characters.
 *
 * @param source Source containing the escape.
 * @param position Mutated to the character after the escape, or EOF if incomplete.
 */
function advanceEscape(source: string, position: LexPosition): void {
	position.index++;
	position.column++;
	if (position.index >= source.length) {
		return;
	}
	if (source[position.index] === '\r' || source[position.index] === '\n') {
		advanceLine(source, position);
	} else {
		position.index++;
		position.column++;
	}
}

/**
 * Consumes one Ruby interpolation expression after its opening `#{`.
 *
 * The function mutates `position` through the balanced closing brace or EOF.
 * Quoted literals inside the expression are consumed recursively, while their
 * braces and quotes remain opaque to the interpolation-depth counter.
 *
 * @param source Source containing the interpolation.
 * @param position Mutated from the first expression character to the closing
 * brace's successor, or EOF when the interpolation is incomplete.
 */
function scanInterpolation(source: string, position: LexPosition): void {
	let depth = 1;
	while (position.index < source.length && depth > 0) {
		const character = source[position.index];
		if (character === '\r' || character === '\n') {
			advanceLine(source, position);
		} else if (character === '\\') {
			advanceEscape(source, position);
		} else if (character === '\'' || character === '"') {
			const quote = character;
			position.index++;
			position.column++;
			scanQuotedString(source, position, quote);
		} else if (character === '#') {
			const lineComment = source[position.index - 1] === '\n' || source[position.index - 1] === '\r';
			if (lineComment) {
				while (position.index < source.length && source[position.index] !== '\r' && source[position.index] !== '\n') {
					position.index++;
					position.column++;
				}
			} else {
				position.index++;
				position.column++;
			}
		} else if (character === '{') {
			depth++;
			position.index++;
			position.column++;
		} else if (character === '}') {
			depth--;
			position.index++;
			position.column++;
		} else {
			position.index++;
			position.column++;
		}
	}
}

/**
 * Consumes a quoted string after its opening delimiter.
 *
 * The function mutates `position` through the matching unescaped quote or EOF.
 * Double-quoted strings also consume nested `#{...}` interpolation expressions;
 * single-quoted strings treat interpolation syntax as ordinary text.
 *
 * @param source Source containing the quoted body.
 * @param position Mutated from the character after the opening quote to the
 * character after the closing quote, or EOF when the string is incomplete.
 * @param quote Opening delimiter, either `'` or `"`.
 */
function scanQuotedString(source: string, position: LexPosition, quote: string): void {
	while (position.index < source.length) {
		const character = source[position.index];
		if (character === '\\') {
			advanceEscape(source, position);
		} else if (character === '\r' || character === '\n') {
			advanceLine(source, position);
		} else if (quote === '"' && character === '#' && source[position.index + 1] === '{') {
			position.index += 2;
			position.column += 2;
			scanInterpolation(source, position);
		} else {
			position.index++;
			position.column++;
			if (character === quote) {
				return;
			}
		}
	}
}

/** Returns whether `<<` can start a heredoc rather than a shift expression. */
function canStartHeredoc(source: string, index: number, previous: Token | undefined): boolean {
	const followsExpression =
		previous?.kind === 'identifier' ||
		previous?.kind === 'number' ||
		previous?.kind === 'string' ||
		previous?.kind === 'symbol' ||
		previous?.kind === 'constant' ||
		previous?.kind === 'variable' ||
		[')', ']', '}'].includes(previous?.value ?? '');

	return !followsExpression &&
		(index === 0 || /\s/.test(source[index - 1] ?? '') ||
			previous?.kind === 'operator' || previous?.kind === 'newline' || previous?.kind === 'comment');
}

/**
 * Reads a heredoc opener at `index` without mutating lexer state.
 *
 * This helper is side-effect free: it accepts explicit source coordinates and
 * only returns offsets for the caller to apply. A return value of `undefined`
 * means `<<` is not recognized as a supported heredoc opener and should be
 * handled by the ordinary operator path.
 *
 * For quoted terminators, the surrounding quote is not included in
 * `terminator`. This keeps the value directly comparable with the closing
 * line. For `<<-LABEL` and `<<~LABEL`, `allowIndent` is true; bare `<<LABEL`
 * requires the terminator to begin in column zero.
 *
 * @param source Complete Ruby source text.
 * @param index Offset of the first `<` in `<<`.
 * @param column Zero-based column of that first `<`.
 * @returns Opener metadata, or `undefined` when no supported opener starts here.
 */
function readHeredocOpener(source: string, index: number, column: number): HeredocOpener | undefined {
	if (source[index] !== '<' || source[index + 1] !== '<') {
		return undefined;
	}
	let cursor = index + 2;
	let endColumn = column + 2;
	let allowIndent = false;
	if (source[cursor] === '-' || source[cursor] === '~') {
		allowIndent = true;
		cursor++;
		endColumn++;
	}
	const quote = source[cursor];
	if (quote === '\'' || quote === '"' || quote === '`') {
		const terminatorStart = ++cursor;
		endColumn++;
		while (cursor < source.length && source[cursor] !== '\r' && source[cursor] !== '\n') {
			if (source[cursor] === quote) {
				const terminator = source.slice(terminatorStart, cursor);
				return terminator
					? { terminator, allowIndent, end: cursor + 1, endColumn: endColumn + 1 }
					: undefined;
			}
			cursor++;
			endColumn++;
		}
		return undefined;
	}
	const terminatorStart = cursor;
	if (!isIdentifierStart(source[cursor])) {
		return undefined;
	}
	while (/[A-Za-z0-9_]/.test(source[cursor] ?? '')) {
		cursor++;
		endColumn++;
	}
	const terminator = source.slice(terminatorStart, cursor);
	return terminator ? { terminator, allowIndent, end: cursor, endColumn } : undefined;
}

/**
 * Consumes one heredoc body through its terminator or EOF.
 *
 * This helper is deliberately stateful: it mutates `position.index`,
 * `position.line`, and `position.column` across every body line, including the
 * terminator line and its newline. The caller must discard an opening line's
 * queued opener before invoking it and continue tokenization from the updated
 * cursor.
 *
 * No Ruby tokens are emitted for the body. Braces, quotes, comments, and all
 * Ruby keywords inside the heredoc therefore cannot affect symbol or scope
 * state. For indented forms, only leading spaces and tabs are removed before
 * comparing a complete closing line with the terminator.
 *
 * @param source Complete Ruby source text.
 * @param position Mutable cursor initially positioned at the first body-line
 * character; advanced to the first character after the terminator line, or EOF.
 * @param opener Opener metadata defining the terminator and indentation rule.
 */
function scanHeredocBody(source: string, position: LexPosition, opener: HeredocOpener): void {
	while (position.index < source.length) {
		let lineEnd = position.index;
		while (source[lineEnd] !== '\r' && source[lineEnd] !== '\n' && lineEnd < source.length) {
			lineEnd++;
		}
		const line = source.slice(position.index, lineEnd);
		const candidate = opener.allowIndent ? line.replace(/^[ \t]*/, '') : line;
		const terminated = candidate === opener.terminator || candidate === opener.terminator + '\t' ||
			/^[ \t]*$/.test(candidate.slice(opener.terminator.length)) && candidate.startsWith(opener.terminator);
		position.index = lineEnd;
		position.column += lineEnd - (position.index - line.length);
		if (position.index < source.length) {
			advanceLine(source, position);
		}
		if (terminated) {
			return;
		}
	}
}

/**
 * Tokenizes the source while preserving 1-based lines and 0-based columns.
 *
 * String contents, regular-expression bodies, and comments are emitted as
 * opaque tokens so Ruby keywords inside them cannot affect scope tracking.
 *
 * @param source Ruby source text to scan.
 * @param lineOffset Number of source lines preceding an embedded Ruby block.
 * @returns Tokens in source order, including newline and comment tokens.
 */
function tokenize(source: string, lineOffset: number): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	let line = 1;
	let column = 0;
	let previous: Token | undefined;
	const pendingHeredocs: HeredocOpener[] = [];

	/** Appends one token and updates the state used to recognize regex literals. */
	const add = (kind: TokenKind, value: string, tokenLine = line, tokenColumn = column): Token => {
		const token = { kind, value, line: tokenLine + lineOffset, column: tokenColumn };
		tokens.push(token);
		if (kind !== 'comment' && (kind !== 'newline' || value === '\n')) {
			previous = token;
		}
		return token;
	};

	while (index < source.length) {
		const character = source[index];
		const tokenLine = line;
		const tokenColumn = column;

		if (character === '\r' || character === '\n') {
			add('newline', '\n', tokenLine, tokenColumn);
			if (character === '\r' && source[index + 1] === '\n') {
				index += 2;
			} else {
				index++;
			}
			line++;
			column = 0;
			const position: LexPosition = { index, line, column };
			while (pendingHeredocs.length > 0) {
				scanHeredocBody(source, position, pendingHeredocs.shift()!);
			}
			index = position.index;
			line = position.line;
			column = position.column;
			continue;
		}
		if (character === ' ' || character === '\t' || character === '\f' || character === '\v') {
			index++;
			column++;
			continue;
		}
		if (character === '#') {
			const start = index + 1;
			while (index < source.length && source[index] !== '\r' && source[index] !== '\n') {
				index++;
				column++;
			}
			const comment = source.slice(start, index);
			add('comment', comment.startsWith(' ') ? comment.slice(1) : comment, tokenLine, tokenColumn);
			continue;
		}
		const heredoc = canStartHeredoc(source, index, previous)
			? readHeredocOpener(source, index, column)
			: undefined;
		if (heredoc) {
			pendingHeredocs.push(heredoc);
			add('string', '"', tokenLine, tokenColumn);
			index = heredoc.end;
			column = heredoc.endColumn;
			continue;
		}
		if (character === '\'' || character === '"') {
			const quote = character;
			index++;
			column++;
			const position: LexPosition = { index, line, column };
			scanQuotedString(source, position, quote);
			index = position.index;
			line = position.line;
			column = position.column;
			add('string', quote, tokenLine, tokenColumn);
			continue;
		}
		if (character === '/' && regexCanStart(previous)) {
			index++;
			column++;
			let characterClass = false;
			while (index < source.length) {
				const current = source[index];
				if (current === '\r' || current === '\n') {
					index += current === '\r' && source[index + 1] === '\n' ? 2 : 1;
					line++;
					column = 0;
					continue;
				}
				if (current === '\\') {
					index++;
					column++;
					if (index >= source.length) {
						continue;
					}
					if (source[index] === '\r' || source[index] === '\n') {
						index += source[index] === '\r' && source[index + 1] === '\n' ? 2 : 1;
						line++;
						column = 0;
					} else {
						index++;
						column++;
					}
					continue;
				}
				index++;
				column++;
				if (current === '[') {
					characterClass = true;
				} else if (current === ']') {
					characterClass = false;
				} else if (current === '/' && !characterClass) {
					while (/[a-z]/i.test(source[index] ?? '')) {
						index++;
						column++;
					}
					break;
				}
			}
			add('string', '/', tokenLine, tokenColumn);
			continue;
		}
		if (character === ':' && ![':'].includes(source[index + 1] ?? '')) {
			let end = index + 1;
			let quote: string | undefined;
			if (source[end] === '\'' || source[end] === '"') {
				quote = source[end++];
				while (end < source.length && source[end] !== quote) {
					end += source[end] === '\\' ? 2 : 1;
				}
				if (source[end] === quote) {
					end++;
				}
			} else {
				while (isIdentifierPart(source[end]) || source[end] === '?' || source[end] === '!') {
					end++;
				}
			}
			if (end > index + 1) {
				const value = source.slice(index, end);
				const lines = value.replace(/\r\n?/g, '\n').split('\n');
				index = Math.min(end, source.length);
				line += lines.length - 1;
				column = lines.length > 1 ? lines[lines.length - 1].length : column + value.length;
				add('symbol', value, tokenLine, tokenColumn);
				continue;
			}
		}
		if (character === '@') {
			const atCount = source[index + 1] === '@' ? 2 : 1;
			let end = index + atCount;
			while (isIdentifierPart(source[end])) {
				end++;
			}
			const value = source.slice(index, end);
			index = end;
			column += value.length;
			add('variable', value, tokenLine, tokenColumn);
			continue;
		}
		if (isIdentifierStart(character)) {
			let end = index + 1;
			while (isIdentifierPart(source[end])) {
				end++;
			}
			const value = source.slice(index, end);
			index = end;
			column += value.length;
			add(/^[A-Z]/.test(value) ? 'constant' : 'identifier', value, tokenLine, tokenColumn);
			continue;
		}
		if (/[0-9]/.test(character) || character === '.' && /[0-9]/.test(source[index + 1] ?? '')) {
			let end = index;
			if (source[index] === '0' && /[xXbBoO]/.test(source[index + 1] ?? '')) {
				end += 2;
				while (/[0-9A-Fa-f_]/.test(source[end] ?? '')) {
					end++;
				}
			} else {
				while (/[0-9_]/.test(source[end] ?? '')) {
					end++;
				}
				if (source[end] === '.') {
					end++;
					while (/[0-9_]/.test(source[end] ?? '')) {
						end++;
					}
				}
				if (/[eE]/.test(source[end] ?? '')) {
					end++;
					if (/[+-]/.test(source[end] ?? '')) {
						end++;
					}
					while (/[0-9_]/.test(source[end] ?? '')) {
						end++;
					}
				}
			}
			const value = source.slice(index, end);
			index = end;
			column += value.length;
			add('number', value, tokenLine, tokenColumn);
			continue;
		}

		const pair = source.slice(index, index + 2);
		if (['::', '=>', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>', '+=', '-=', '*=', '/='].includes(pair)) {
			index += 2;
			column += 2;
			add('operator', pair, tokenLine, tokenColumn);
			continue;
		}
		index++;
		column++;
		add('operator', character, tokenLine, tokenColumn);
	}
	return tokens;
}

/** Returns whether a token can participate in a Ruby name. */
function isNameToken(token: Token | undefined): boolean {
	return token?.kind === 'identifier' || token?.kind === 'constant' || token?.kind === 'variable';
}

/** Returns whether a token is a Ruby predicate or bang method suffix. */
function isMethodSuffix(token: Token | undefined): boolean {
	return token?.value === '?' || token?.value === '!';
}

/**
 * Returns whether the token at `index` is a method suffix attached to the
 * immediately preceding identifier without intervening source text.
 */
function isAttachedMethodSuffix(tokens: Token[], index: number): boolean {
	const suffix = tokens[index];
	const method = tokens[index - 1];
	return isMethodSuffix(suffix) &&
		method?.kind === 'identifier' &&
		method.line === suffix.line &&
		method.column + method.value.length === suffix.column;
}

/**
 * Reads a possibly namespaced constant or variable name.
 *
 * @param tokens Token stream containing the name.
 * @param start Index of the first name component.
 * @returns The qualified name and the index immediately after it.
 */
function readQualifiedName(tokens: Token[], start: number): { name: string; next: number } {
	let name = tokens[start]?.value ?? '';
	let next = start + 1;
	while (tokens[next]?.value === '::' && isNameToken(tokens[next + 1])) {
		name += '::' + tokens[next + 1].value;
		next += 2;
	}
	return { name, next };
}

/** Returns whether a token terminates a Ruby statement. */
function isNewline(token: Token | undefined): boolean {
	return token?.kind === 'newline' || token?.value === ';';
}

/** Returns whether the token at `index` is a keyword-shaped hash label. */
function isKeywordLabel(tokens: Token[], index: number): boolean {
	return tokens[index]?.kind === 'identifier' && tokens[index + 1]?.value === ':';
}

function readOperatorMethodName(tokens: Token[], start: number): { name: string; next: number } | undefined {
	const token = tokens[start];
	if (!token || token.kind === 'newline') {
		return undefined;
	}
	if (token.value === '[' && tokens[start + 1]?.value === ']') {
		const setter = tokens[start + 2]?.value === '=';
		return { name: setter ? '[]=' : '[]', next: start + (setter ? 3 : 2) };
	}
	const operators = ['+', '-', '+@', '-@', '!', '*', '/', '%', '**', '&', '|', '^', '~', '<<', '>>', '==', '===', '!=', '=~', '!~', '<', '<=', '>', '>=', '<=>'];
	const pair = [token.value, tokens[start + 1]?.value].join('');
	if (operators.includes(pair)) {
		return { name: pair, next: start + 2 };
	}
	return operators.includes(token.value) ? { name: token.value, next: start + 1 } : undefined;
}

/**
 * Extracts method parameter names from a parenthesized parameter list.
 *
 * Default-value expressions and nested delimiters are skipped when selecting
 * the declared name for each comma-separated segment.
 */
function parseParams(tokens: Token[], start: number): string[] {
	if (tokens[start]?.value !== '(') {
		return [];
	}
	const params: string[] = [];
	let depth = 0;
	let segmentStart = start + 1;
	for (let index = start; index < tokens.length; index++) {
		const token = tokens[index];
		if (token.value === '(' || token.value === '[' || token.value === '{') {
			depth++;
		} else if (token.value === ')' || token.value === ']' || token.value === '}') {
			depth--;
			if (depth === 0 && token.value === ')') {
				const segment = tokens.slice(segmentStart, index);
				const candidates = segment.filter(item => isNameToken(item) || item.value === '*' || item.value === '&');
				const name = candidates.find(item => item.kind === 'identifier' || item.kind === 'variable');
				if (name) {
					params.push(name.value.replace(/^[*&]+/, ''));
				}
				break;
			}
		} else if (token.value === ',' && depth === 1) {
			const name = tokens.slice(segmentStart, index).find(item => item.kind === 'identifier' || item.kind === 'variable');
			if (name) {
				params.push(name.value);
			}
			segmentStart = index + 1;
		}
	}
	return params;
}

/** Extracts method parameter names from a line-ending bare parameter list. */
function parseBareParams(tokens: Token[], start: number): string[] {
	const params: string[] = [];
	let segmentStart = start;
	for (let index = start; index <= tokens.length; index++) {
		const token = tokens[index];
		if (!token || token.value === ',' || isNewline(token)) {
			const name = tokens.slice(segmentStart, index).find(candidate =>
				candidate.kind === 'identifier' || candidate.kind === 'variable');
			if (name && !params.includes(name.value)) {
				params.push(name.value);
			}
			segmentStart = index + 1;
		}
		if (!token || isNewline(token)) {
			break;
		}
	}
	return params;
}

/**
 * Infers a simple Ruby type from the tokens on an assignment's right side.
 *
 * Supports literals, constructor calls, and methods whose leading YARD
 * `@return [Type]` comment was registered during this scan.
 */
function inferFromTokens(
	tokens: Token[],
	methodReturns: Map<ScopeNode, Map<string, string>>,
	scope: ScopeNode
): string | undefined {
	const useful = tokens.filter(token => token.kind !== 'newline');
	if (useful.length === 0) {
		return undefined;
	}
	const first = useful[0];
	if (first.kind === 'string') {
		return 'String';
	}
	if (first.kind === 'symbol') {
		return 'Symbol';
	}
	if (first.kind === 'number') {
		if (/^0[xXbBoO]/.test(first.value)) {
			return 'Integer';
		}
		return first.value.includes('.') || /[eE]/.test(first.value) ? 'Float' : 'Integer';
	}
	if (first.value === '[') {
		return 'Array';
	}
	if (first.value === '{') {
		return 'Hash';
	}
	if (first.value === 'true' || first.value === 'false') {
		return 'Boolean';
	}

	let index = useful[0].value === 'self' || useful[0].value === 'self.' ? 2 : 0;
	const qualified = readQualifiedName(useful, index);
	if (qualified.name && useful[qualified.next]?.value === '.') {
		index = qualified.next + 1;
		if (useful[index]?.value === 'new') {
			return qualified.name;
		}
	}
	const callStart = useful[0]?.value === 'self' && useful[1]?.value === '.' ? 2 : 0;
	if (useful[callStart]?.kind === 'identifier') {
		let callName = useful[callStart].value;
		const suffix = useful[callStart + 1];
		if (isMethodSuffix(suffix)) {
			callName += suffix.value;
		}
		return methodReturns.get(scope)?.get(callName);
	}
	return undefined;
}

/** Adds a symbol unless the same name, kind, and line already exists. */
function addUniqueSymbol(scope: ScopeNode, symbol: SymbolInfo): void {
	if (!scope.symbols.some(existing => existing.name === symbol.name && existing.kind === symbol.kind && existing.line === symbol.line)) {
		scope.symbols.push(symbol);
	}
}

/** Maps an assignment token to its corresponding symbol kind. */
function assignmentTarget(token: Token): SymbolKind | undefined {
	if (token.kind === 'variable') {
		return token.value.startsWith('@@') ? 'cvar' : 'ivar';
	}
	return token.kind === 'constant' ? 'constant' : token.kind === 'identifier' ? 'lvar' : undefined;
}

/**
 * Distinguishes a `{ ... }` block from a hash or interpolation delimiter.
 *
 * The preceding tokens are examined because both constructs close with `}` and
 * only block braces should create a child scope.
 */
function isBlockBrace(tokens: Token[], index: number, lineStart: number): boolean {
	const previous = tokens[index - 1];
	if (!previous || previous.line !== tokens[index].line) {
		return false;
	}
	const significant = tokens.slice(lineStart, index).filter(token => token.kind !== 'comment' && !isNewline(token));
	if (significant.some(token => token.value === '=>') || ['=', '(', '[', ',', ':', 'return'].includes(previous.value)) {
		return false;
	}
	return previous.kind === 'identifier' ||
		isAttachedMethodSuffix(tokens, index - 1) ||
		previous.value === ')' ||
		previous.value === ']' ||
		previous.value === '}';
}

/** Returns whether the token at `index` opens a block parameter list. */
function isBlockParameterPipe(tokens: Token[], index: number, frames: ScopeFrame[]): boolean {
	const token = tokens[index];
	const previous = tokens[index - 1];
	const frame = frames[frames.length - 1];

	return token.value === '|' &&
		previous?.line === token.line &&
		(previous.value === 'do' || previous.value === '{') &&
		frame?.createsScope === true &&
		frame.scope.type === 'block';
}

/**
 * Performs a tolerant, dependency-free scan of Ruby source and builds its symbol
 * and lexical-scope tables.
 *
 * Malformed or unfinished constructs are retained as open until the final
 * source line rather than causing the analyzer to throw.
 *
 * @param filePath Path attached to the returned table.
 * @param source Ruby source text to analyze.
 * @param lineOffset Number of original-document lines before `source`.
 * @returns A symbol table whose scopes use original-document line numbers.
 */
export function analyzeRubySource(filePath: string, source: string, lineOffset = 0): FileSymbolTable {
	const finalLine = source.replace(/\r\n?/g, '\n').split('\n').length + lineOffset;
	const root: ScopeNode = {
		type: 'global',
		startLine: lineOffset + 1,
		endLine: finalLine,
		symbols: [],
		children: []
	};
	const tokens = tokenize(source, lineOffset);
	const frames: ScopeFrame[] = [{ scope: root, closer: 'end', createsScope: true, openedOnLine: root.startLine }];
	const pendingComments: { line: number; text: string }[] = [];
	const methodReturns = new Map<ScopeNode, Map<string, string>>();
	const scopeParents = new Map<ScopeNode, ScopeNode>();
	const deferred: Array<{ symbol: SymbolInfo; tokens: Token[]; scope: ScopeNode }> = [];
	let lineStart = 0;
	let lineHasCode = false;

	/** Returns the innermost frame that creates a declaration scope. */
	const activeScope = (): ScopeNode => {
		for (let index = frames.length - 1; index >= 0; index--) {
			if (frames[index].createsScope) {
				return frames[index].scope;
			}
		}
		return root;
	};
	const methodOwnerScope = (scope: ScopeNode): ScopeNode => {
		let owner = scope;
		while (owner.type === 'method' || owner.type === 'block') {
			owner = scopeParents.get(owner) ?? root;
		}
		return owner;
	};
	/** Consumes a contiguous comment block only when it directly precedes `line`. */
	const consumeComment = (line: number): string | undefined => {
		if (!pendingComments.length || pendingComments[pendingComments.length - 1].line >= line ||
			pendingComments[pendingComments.length - 1].line < line - 1) {
			return undefined;
		}
		const comment = pendingComments.map(item => item.text).join('\n');
		pendingComments.length = 0;
		return comment;
	};

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		const value = token.value;

		if (token.kind === 'comment') {
			if (lineHasCode) {
				pendingComments.length = 0;
				continue;
			}
			const last = pendingComments[pendingComments.length - 1];
			if (last && last.line + 1 === token.line) {
				pendingComments.push({ line: token.line, text: token.value });
			} else {
				pendingComments.splice(0, pendingComments.length, { line: token.line, text: token.value });
			}
			continue;
		}
		if (isNewline(token)) {
			lineStart = index + 1;
			if (token.kind === 'newline') {
				lineHasCode = false;
			}
			continue;
		}
		lineHasCode = true;

		if (value === 'end' &&
			!isKeywordLabel(tokens, index) &&
			!['.', '::'].includes(tokens[index - 1]?.value ?? '')) {
			pendingComments.length = 0;
			for (let frameIndex = frames.length - 1; frameIndex > 0; frameIndex--) {
				if (frames[frameIndex].closer === 'end') {
					const [frame] = frames.splice(frameIndex, 1);
					if (frame.createsScope) {
						frame.scope.endLine = token.line;
					}
					break;
				}
			}
			continue;
		}
		if (value === '}' && frames.some(frame => frame.closer === 'brace')) {
			pendingComments.length = 0;
			for (let frameIndex = frames.length - 1; frameIndex > 0; frameIndex--) {
				if (frames[frameIndex].closer === 'brace') {
					const [frame] = frames.splice(frameIndex, 1);
					if (frame.createsScope) {
						frame.scope.endLine = token.line;
					}
					break;
				}
			}
			continue;
		}

		if (token.kind === 'identifier' &&
			!isKeywordLabel(tokens, index) &&
			(value === 'class' || value === 'module' || value === 'def')) {
			const qualifiedIndex = index + 1;
			if (value === 'class' && tokens[qualifiedIndex]?.value === '<<') {
				const receiver = readQualifiedName(tokens, qualifiedIndex + 1);
				if (!isNameToken(tokens[qualifiedIndex + 1]) || !receiver.name) {
					pendingComments.length = 0;
					continue;
				}
				const scope = activeScope();
				const child: ScopeNode = {
					type: 'class',
					name: `<< ${receiver.name}`,
					startLine: token.line,
					endLine: finalLine,
					symbols: [],
					children: []
				};
				scope.children.push(child);
				scopeParents.set(child, scope);
				frames.push({ scope: child, closer: 'end', createsScope: true, openedOnLine: token.line });
				pendingComments.length = 0;
				continue;
			}
			let definition = readQualifiedName(tokens, qualifiedIndex);
			let definitionToken = tokens[qualifiedIndex];
			const operatorDefinition = value === 'def' ? readOperatorMethodName(tokens, qualifiedIndex) : undefined;
			if (operatorDefinition) {
				definition = operatorDefinition;
				definitionToken = tokens[qualifiedIndex];
			}
			let params: string[] = [];
			if (!operatorDefinition && value === 'def' && tokens[definition.next]?.value === '.' && isNameToken(tokens[definition.next + 1])) {
				const methodToken = tokens[definition.next + 1];
				definition = { name: `${definition.name}.${methodToken.value}`, next: definition.next + 2 };
				definitionToken = methodToken;
			}
			if (!operatorDefinition && !isNameToken(definitionToken) || !definition.name) {
				pendingComments.length = 0;
				continue;
			}
			const scope = activeScope();
			const rawComment = consumeComment(token.line);
			let definitionName = definition.name;
			const suffix = tokens[definition.next];
			const lastNameToken = tokens[definition.next - 1];
			if (value === 'def' && (isMethodSuffix(suffix) ||
				suffix?.value === '=' && lastNameToken.line === suffix.line &&
				lastNameToken.column + lastNameToken.value.length === suffix.column)) {
				definitionName += suffix.value;
				definition.next++;
				index = definition.next - 1;
			}
			const symbol: SymbolInfo = {
				name: definitionName,
				kind: value === 'class' ? 'class' : value === 'module' ? 'module' : 'method',
				line: definitionToken.line,
				column: definitionToken.column,
				rawComment
			};
			if (value === 'class') {
				const lessThan = tokens.slice(definition.next).find(item => item.line > token.line || isNewline(item) || item.value === '<');
				if (lessThan?.value === '<') {
					const superIndex = tokens.indexOf(lessThan, definition.next) + 1;
					if (tokens[superIndex]) {
						symbol.superClass = readQualifiedName(tokens, superIndex).name;
					}
				}
			}
			if (value === 'def') {
				params = tokens[definition.next]?.value === '('
					? parseParams(tokens, definition.next)
					: parseBareParams(tokens, definition.next);
				symbol.params = params;
				const methodReturn = rawComment ? METHOD_RETURNS.exec(rawComment)?.[1].trim() : undefined;
				if (methodReturn) {
					const returns = methodReturns.get(scope) ?? new Map<string, string>();
					returns.set(definitionName.replace(/^self\./, ''), methodReturn);
					methodReturns.set(scope, returns);
				}
			}
			addUniqueSymbol(scope, symbol);
			const child: ScopeNode = {
				type: value === 'def' ? 'method' : value,
				name: definitionName,
				startLine: token.line,
				endLine: finalLine,
				symbols: [],
				children: []
			};
			scope.children.push(child);
			scopeParents.set(child, scope);
			frames.push({ scope: child, closer: 'end', createsScope: true, openedOnLine: token.line });
			if (value === 'def') {
				for (const param of params) {
					addUniqueSymbol(child, {
						name: param,
						kind: 'param',
						line: token.line,
						column: Math.max(0, definitionToken.column + definitionToken.value.length + 1)
					});
				}
			}
			continue;
		}

		if (token.kind === 'identifier' && CONTROL_KEYWORDS.has(value) && !isKeywordLabel(tokens, index)) {
			const hasPreviousCode = tokens.slice(lineStart, index).some(candidate =>
				candidate.kind !== 'comment' && candidate.kind !== 'newline');
			const previous = tokens[index - 1];
			const postfix = hasPreviousCode && !['=', '(', '[', ','].includes(previous?.value ?? '');
			if (!postfix) {
				const scope = activeScope();
				frames.push({ scope, closer: 'end', createsScope: false, openedOnLine: token.line });
				const iterator = tokens[index + 1];
				if (value === 'for' && iterator?.kind === 'identifier' && tokens[index + 2]?.value === 'in') {
					addUniqueSymbol(scope, {
						name: iterator.value,
						kind: 'lvar',
						line: iterator.line,
						column: iterator.column
					});
				}
			}
			pendingComments.length = 0;
			continue;
		}

		if (value === 'do') {
			const controlFrame = frames[frames.length - 1];
			if (!controlFrame.createsScope && controlFrame.openedOnLine === token.line) {
				continue;
			}
			const scope = activeScope();
			const child: ScopeNode = {
				type: 'block',
				startLine: token.line,
				endLine: finalLine,
				symbols: [],
				children: []
			};
			scope.children.push(child);
			scopeParents.set(child, scope);
			frames.push({ scope: child, closer: 'end', createsScope: true, openedOnLine: token.line });
			pendingComments.length = 0;
			continue;
		}

		if (value === '{') {
			const scope = activeScope();
			if (isBlockBrace(tokens, index, lineStart)) {
				const child: ScopeNode = {
					type: 'block',
					startLine: token.line,
					endLine: finalLine,
					symbols: [],
					children: []
				};
				scope.children.push(child);
				scopeParents.set(child, scope);
				frames.push({ scope: child, closer: 'brace', createsScope: true, openedOnLine: token.line });
			} else {
				frames.push({ scope, closer: 'brace', createsScope: false, openedOnLine: token.line });
			}
			continue;
		}

		if (isBlockParameterPipe(tokens, index, frames)) {
			let end = index + 1;
			while (end < tokens.length && tokens[end].value !== '|' && !isNewline(tokens[end])) {
				const candidate = tokens[end++];
				if (candidate.kind === 'identifier' || candidate.kind === 'variable') {
					addUniqueSymbol(frames[frames.length - 1].scope, {
						name: candidate.value,
						kind: 'param',
						line: candidate.line,
						column: candidate.column
					});
				}
			}
		}

		const kind = assignmentTarget(token);
		if (kind && tokens[index + 1]?.value === '=' && tokens[index - 1]?.value !== '.') {
			const scope = activeScope();
			let end = index + 2;
			let bracketDepth = 0;
			while (end < tokens.length && (bracketDepth > 0 || !isNewline(tokens[end]))) {
				const candidate = tokens[end++];
				if (['(', '[', '{'].includes(candidate.value)) {
					bracketDepth++;
				} else if ([')', ']', '}'].includes(candidate.value)) {
					bracketDepth--;
				}
			}
			const symbol: SymbolInfo = {
				name: token.value,
				kind,
				line: token.line,
				column: token.column,
				inferredType: inferFromTokens(tokens.slice(index + 2, end), methodReturns, methodOwnerScope(scope)),
				rawComment: kind === 'constant' ? consumeComment(token.line) : undefined
			};
			if (kind !== 'constant') {
				pendingComments.length = 0;
			}
			addUniqueSymbol(scope, symbol);
			deferred.push({ symbol, tokens: tokens.slice(index + 2, end), scope: methodOwnerScope(scope) });
		} else if (kind === undefined && token.kind !== 'newline') {
			consumeComment(token.line);
		}
	}

	for (const item of deferred) {
		item.symbol.inferredType ??= inferFromTokens(item.tokens, methodReturns, item.scope);
	}
	for (let index = frames.length - 1; index > 0; index--) {
		if (frames[index].createsScope) {
			frames[index].scope.endLine = finalLine;
		}
	}
	return { filePath, rootScope: root };
}

/**
 * Builds one symbol table from every Ruby script embedded in an HTML document.
 *
 * Only `<script>` elements whose `type` is `text/ruby` are included. Child
 * scopes retain their line numbers in the surrounding HTML document.
 *
 * @param filePath Path of the HTML document.
 * @param source Complete HTML source text.
 * @returns Combined top-level table for all embedded Ruby blocks.
 */
export function analyzeHtmlRubySource(filePath: string, source: string): FileSymbolTable {
	const finalLine = source.replace(/\r\n?/g, '\n').split('\n').length;
	const combined: FileSymbolTable = {
		filePath,
		rootScope: {
			type: 'global',
			startLine: 1,
			endLine: finalLine,
			symbols: [],
			children: []
		}
	};
	for (const range of rubyScriptRanges(source)) {
		const bodyOffset = range.start;
		const prefix = source.slice(0, bodyOffset).replace(/\r\n?/g, '\n');
		const lineOffset = prefix.split('\n').length - 1;
		const columnOffset = prefix.length - prefix.lastIndexOf('\n') - 1;
		const table = analyzeRubySource(filePath, source.slice(range.start, range.end), lineOffset);
		const adjustColumns = (scope: ScopeNode): void => {
			for (const symbol of scope.symbols) {
				if (symbol.line === lineOffset + 1) {
					symbol.column += columnOffset;
				}
			}
			for (const child of scope.children) {
				adjustColumns(child);
			}
		};
		adjustColumns(table.rootScope);
		combined.rootScope.symbols.push(...table.rootScope.symbols);
		combined.rootScope.children.push(...table.rootScope.children);
	}
	return combined;
}
