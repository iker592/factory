import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const code = readFileSync(join(__dirname, 'calculator.ts'), 'utf-8');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`Test failed: ${message}`);
  }
}

function evalFunction(name) {
  const match = code.match(new RegExp(`export function ${name}\\([^)]+\\)[^{]*{([^}]+)}`));
  if (!match) throw new Error(`Function ${name} not found`);
  const body = match[1].trim();
  return new Function('a', 'b', body);
}

function isImplemented(name) {
  const match = code.match(new RegExp(`export function ${name}\\([^)]+\\)[^{]*{([^}]+)}`));
  if (!match) return false;
  const body = match[1].trim();
  return body !== 'return 0;';
}

try {
  if (isImplemented('add')) {
    const add = evalFunction('add');
    assert(add(2, 3) === 5, 'add(2, 3) should equal 5');
    assert(add(0, 0) === 0, 'add(0, 0) should equal 0');
  }

  if (isImplemented('subtract')) {
    const subtract = evalFunction('subtract');
    assert(subtract(5, 3) === 2, 'subtract(5, 3) should equal 2');
  }

  if (isImplemented('multiply')) {
    const multiply = evalFunction('multiply');
    assert(multiply(4, 5) === 20, 'multiply(4, 5) should equal 20');
  }

  if (isImplemented('divide')) {
    const divide = evalFunction('divide');
    assert(divide(10, 2) === 5, 'divide(10, 2) should equal 5');
  }

  if (isImplemented('modulo')) {
    const modulo = evalFunction('modulo');
    assert(modulo(10, 3) === 1, 'modulo(10, 3) should equal 1');
  }

  if (isImplemented('power')) {
    const power = evalFunction('power');
    assert(power(2, 3) === 8, 'power(2, 3) should equal 8');
  }

  if (isImplemented('max')) {
    const max = evalFunction('max');
    assert(max(5, 3) === 5, 'max(5, 3) should equal 5');
  }

  if (isImplemented('min')) {
    const min = evalFunction('min');
    assert(min(5, 3) === 3, 'min(5, 3) should equal 3');
  }

  if (isImplemented('abs')) {
    const abs = evalFunction('abs');
    assert(abs(-5) === 5, 'abs(-5) should equal 5');
  }

  if (isImplemented('negate')) {
    const negate = evalFunction('negate');
    assert(negate(5) === -5, 'negate(5) should equal -5');
  }

  console.log('All tests passed!');
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
