/**
 * Кожен MCP-інструмент має Zod-схему, і кожна схема — інструмент.
 * Без схеми validateArgs мовчки пропускає аргументи як є.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { TOOLS } from '../src/mcp/handlers';
import { SCHEMAS } from '../src/mcp/validation';

describe('MCP tools ↔ Zod schemas', () => {
  const toolNames = TOOLS.map(t => t.name);

  it('tool names are unique', () => {
    expect(new Set(toolNames).size).toBe(toolNames.length);
  });

  it('every tool has a validation schema', () => {
    expect(toolNames.filter(n => !SCHEMAS[n])).toEqual([]);
  });

  // unsubscribe був оголошений і описаний у README, але відповідав «Unknown tool»
  it('every tool has a handler', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/mcp/handlers.ts'), 'utf-8');
    expect(toolNames.filter(n => !source.includes(`case '${n}':`))).toEqual([]);
  });

  it('every schema belongs to a tool', () => {
    expect(Object.keys(SCHEMAS).filter(n => !toolNames.includes(n))).toEqual([]);
  });
});
