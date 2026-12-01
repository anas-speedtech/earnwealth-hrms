/**
 * Deliberately small payroll expression evaluator.  It accepts numbers,
 * identifiers, parentheses, arithmetic, comparisons (<, <=, >, >=, =, <>) and
 * the built-ins MIN(a,b) / MAX(a,b) / IF(condition, a, b); database formulas
 * are never passed to JavaScript's eval/Function APIs.
 *
 * The built-ins exist so one payhead formula can express the statutory tier
 * rules directly instead of HR maintaining one payhead row per tier:
 *   PF   -> IF(Basic<=25000, Basic*12%, 3000)     (mandatory tier vs capped tier)
 *   ESIC -> IF(Gross<=21000, GROSS*0.75%, 0)      (4% only up to the wage ceiling)
 */
class PayrollFormulaEngine {
  static identifierFor(name) {
    return String(name || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  }

  // Built-in function names: syntax, not data. They must be excluded from
  // dependency detection so IF/MIN/MAX are not mistaken for payhead refs.
  static BUILTINS() {
    return ['MIN', 'MAX', 'IF'];
  }

  static dependencies(formula) {
    if (!formula) return [];
    return [...new Set((String(formula).match(/[A-Za-z_][A-Za-z0-9_]*/g) || [])
      .map((value) => value.toUpperCase())
      // GROSS is intentionally NOT in this exclusion list: it is a real dependency
      // the resolver must wait on (it only exists once every EARNING has resolved),
      // so "Gross*0.75%" is held until GROSS is populated — the same shape as a
      // reference to a sibling component.
      .filter((value) => !['CTC', 'MONTHLY_CTC', 'ANNUAL_CTC', ...this.BUILTINS()].includes(value)))];
  }

  /**
   * Seed context for whole-expression syntax checks. GROSS is an engine
   * keyword (sum of the EARNING components — see PayrollService's resolver
   * loops); it is supplied here so formulas referencing it pass validation.
   */
  static keywordContext(extra = {}) {
    return { CTC: 1, MONTHLY_CTC: 1, ANNUAL_CTC: 12, GROSS: 1, ...extra };
  }

  static validate(formula) {
    try {
      this.evaluate(formula, this.keywordContext());
      return { valid: true, dependencies: this.dependencies(formula) };
    } catch (error) {
      return { valid: false, error: error.message, dependencies: this.dependencies(formula) };
    }
  }

  static evaluate(formula, context) {
    const source = String(formula || '').trim();
    if (!source) throw new Error('Formula is required.');
    const tokens = this.tokenize(source);
    let index = 0;
    const peek = () => tokens[index];
    const consume = () => tokens[index++];
    const isBuiltin = (name) => this.BUILTINS().includes(name);

    const primary = () => {
      const token = consume();
      if (!token) throw new Error('Unexpected end of formula.');
      if (token.kind === 'number') return token.value;
      if (token.kind === 'identifier') {
        if (isBuiltin(token.value)) {
          // IF(condition, a, b): condition is a comparison, e.g. Basic<=25000.
          if (token.value === 'IF') {
            if (!peek() || peek().value !== '(') throw new Error('IF must be followed by (condition, a, b).');
            consume();
            const cond = compare();
            if (!peek() || consume().value !== ',') throw new Error('IF requires "," after the condition.');
            const then = compare();
            if (!peek() || consume().value !== ',') throw new Error('IF requires "," after the true value.');
            const otherwise = compare();
            if (!peek() || consume().value !== ')') throw new Error('IF is missing its closing parenthesis.');
            return cond ? then : otherwise;
          }
          // MIN(a, b, ...) / MAX(a, b, ...) — the statutory caps:
          // PF = IF(Basic<=25000, Basic*12%, 3000); ESIC = IF(GROSS<=21000, GROSS*0.75%, 0).
          if (!peek() || peek().value !== '(') throw new Error(`${token.value} must be followed by ( ... ).`);
          consume();
          const args = [compare()];
          while (peek() && peek().value === ',') {
            consume();
            args.push(compare());
          }
          if (!peek() || consume().value !== ')') throw new Error(`Missing closing parenthesis for ${token.value}.`);
          if (args.length < 2) throw new Error(`${token.value} needs at least two values.`);
          const nums = args.map((a) => Number(a));
          if (nums.some((n) => !Number.isFinite(n))) throw new Error(`${token.value} values must be numbers.`);
          return token.value === 'MIN' ? Math.min(...nums) : Math.max(...nums);
        }
        const value = context[token.value];
        if (value === undefined) throw new Error(`Unknown component reference: ${token.raw}`);
        if (!Number.isFinite(Number(value))) throw new Error(`Invalid value for ${token.raw}`);
        return Number(value);
      }
      if (token.value === '(') {
        const value = compare();
        if (!peek() || consume().value !== ')') throw new Error('Missing closing parenthesis.');
        return value;
      }
      if (token.value === '-') return -primary();
      if (token.value === '+') return primary();
      throw new Error('Expected a number, component reference, function, or parenthesis.');
    };
    const product = () => {
      let value = primary();
      while (peek() && ['*', '/'].includes(peek().value)) {
        const op = consume().value;
        const right = primary();
        if (op === '/' && right === 0) throw new Error('Division by zero is not allowed.');
        value = op === '*' ? value * right : value / right;
      }
      return value;
    };
    const expression = () => {
      let value = product();
      while (peek() && ['+', '-'].includes(peek().value)) {
        const op = consume().value;
        const right = product();
        value = op === '+' ? value + right : value - right;
      }
      return value;
    };
    // Comparisons are the lowest-precedence level so IF(Basic<=25000, ...)
    // reads naturally: the whole condition is a comparison expression.
    const compare = () => {
      let value = expression();
      while (peek() && ['<', '<=', '>', '>=', '=', '<>'].includes(peek().value)) {
        const op = consume().value;
        const right = expression();
        value = op === '<' ? value < right
          : op === '<=' ? value <= right
          : op === '>' ? value > right
          : op === '>=' ? value >= right
          : op === '=' ? value === right
          : value !== right;
      }
      return value;
    };
    const result = compare();
    if (peek()) throw new Error(`Unexpected token: ${peek().raw}`);
    if (!Number.isFinite(result)) throw new Error('Formula result must be a finite number.');
    return result;
  }

  static tokenize(source) {
    const tokens = [];
    let pos = 0;
    while (pos < source.length) {
      const rest = source.slice(pos);
      const whitespace = rest.match(/^\s+/);
      if (whitespace) { pos += whitespace[0].length; continue; }
      const number = rest.match(/^(\d+(?:\.\d+)?)(%?)/);
      if (number) {
        tokens.push({ kind: 'number', value: Number(number[1]) * (number[2] ? 0.01 : 1), raw: number[0] });
        pos += number[0].length; continue;
      }
      const identifier = rest.match(/^[A-Za-z_][A-Za-z0-9_]*/);
      if (identifier) {
        tokens.push({ kind: 'identifier', value: identifier[0].toUpperCase(), raw: identifier[0] });
        pos += identifier[0].length; continue;
      }
      // Two-character comparison operators must be matched before their
      // single-character prefixes (<=, >=, <>).
      const twoChar = ['<=', '>=', '<>'].find((op) => rest.startsWith(op));
      if (twoChar) {
        tokens.push({ kind: 'operator', value: twoChar, raw: twoChar });
        pos += 2; continue;
      }
      if ('+-*/()<>=, '.includes(rest[0])) {
        tokens.push({ kind: 'operator', value: rest[0], raw: rest[0] });
        pos += 1; continue;
      }
      throw new Error(`Invalid character in formula: ${rest[0]}`);
    }
    return tokens;
  }
}

module.exports = { PayrollFormulaEngine };
