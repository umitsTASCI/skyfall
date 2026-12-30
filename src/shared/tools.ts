import type { ToolSpec } from './types.ts';

const pointSchema = {
  type: 'object',
  description: 'A target: an element id from the latest look (preferred) or screen pixel coordinates.',
  properties: {
    element: { type: 'string', description: 'Element id from the latest look, e.g. "n4".' },
    x: { type: 'number', description: 'Screen pixel X.' },
    y: { type: 'number', description: 'Screen pixel Y.' },
  },
  additionalProperties: false,
};

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'look',
    description:
      'Look at the screen. Returns the active or bound window, a table of numbered accessibility controls (n1, n2, …) with names, roles, values and bounds, visible text, and — when vision is available and allowed — a screenshot. Call this before acting and again after actions to verify what changed. Ids from a look are valid until the next look.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'update_plan',
    description: 'Show or update a short step plan for the current task in Skyfall\'s interface. Use 2–7 short steps for multi-step work.',
    parameters: {
      type: 'object',
      properties: {
        steps: { type: 'array', items: { type: 'string' }, description: 'Short step titles in order.' },
        current: { type: 'integer', description: 'Zero-based index of the step in progress.' },
      },
      required: ['steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'annotate',
    description:
      'Draw guidance on top of the screen for the user: ring, box, arrow, label, spotlight or a step card. Works in every mode, including Dry run and Guide. Use element ids from the latest look (or x/y/width/height in screen pixels). Annotations fade after the duration.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['ring', 'box', 'arrow', 'label', 'spotlight', 'step'] },
        element: { type: 'string', description: 'Element id to point at.' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        to_x: { type: 'number', description: 'Arrow tip X (optional; defaults to the element center).' },
        to_y: { type: 'number' },
        label: { type: 'string', description: 'Short label text for ring/box/arrow/label/spotlight.' },
        text: { type: 'string', description: 'Text for a step card or label.' },
        index: { type: 'integer', description: 'Step number for kind=step (1-based).' },
        total: { type: 'integer', description: 'Total steps for kind=step.' },
        duration_ms: { type: 'integer', description: 'How long to keep it (1000–60000). Step cards stay until the task ends.' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'click',
    description:
      'Click a control or screen point. Prefer {"element":"n3"} from the latest look. In Drive/Live this moves the real pointer and clicks; in Background it activates the control through its accessibility pattern (Invoke/Toggle/Select/Expand) without touching the mouse, and element is required.',
    parameters: {
      type: 'object',
      properties: {
        element: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', minimum: 1, maximum: 3 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'type_text',
    description:
      'Type text. In Drive/Live it types with the real keyboard into the focused field (optionally clicking element first); add submit=true to press Enter after typing. In Background it sets the value of the given element through accessibility, without the keyboard. Password fields always need the user\'s OK.',
    parameters: {
      type: 'object',
      properties: {
        element: { type: 'string', description: 'Field to type into.' },
        text: { type: 'string', description: 'Exact text to type.' },
        submit: { type: 'boolean', description: 'Press Enter after typing (Drive/Live only).' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'press_keys',
    description: 'Press a key or key combination, e.g. "enter", "tab", "esc", "ctrl+s", "ctrl+a", "alt+tab". Drive/Live only.',
    parameters: {
      type: 'object',
      properties: { keys: { type: 'string' } },
      required: ['keys'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description: 'Scroll up, down, left or right. In Drive/Live this uses the mouse wheel at the element or point; in Background it uses the control\'s scroll pattern.',
    parameters: {
      type: 'object',
      properties: {
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', description: 'Number of wheel clicks or notches (1–30).' },
        element: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
      },
      required: ['direction'],
      additionalProperties: false,
    },
  },
  {
    name: 'drag',
    description: 'Drag with the left mouse button from one target to another (Drive/Live only). Targets are {"element":"n2"} or {"x":..,"y":..}.',
    parameters: {
      type: 'object',
      properties: { from: pointSchema, to: pointSchema },
      required: ['from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'hover',
    description: 'Move the pointer over a control or point without clicking, e.g. to reveal a menu or tooltip (Drive/Live only).',
    parameters: {
      type: 'object',
      properties: { element: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' } },
      additionalProperties: false,
    },
  },
  {
    name: 'open',
    description:
      'Open an allowlisted app, folder or http(s) link. Supported apps: notepad, calculator, paint, explorer, downloads, documents, pictures, desktop, settings, edge, chrome, firefox, word, excel, powerpoint, outlook, vscode. Example: {"target":"calculator"} or {"target":"https://example.com"}.',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: 'App, folder alias or http(s) URL.' } },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait',
    description: 'Pause briefly so a window or page can settle before the next look (100–10000 ms).',
    parameters: {
      type: 'object',
      properties: { ms: { type: 'integer', minimum: 100, maximum: 10000 } },
      required: ['ms'],
      additionalProperties: false,
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question when a decision or missing detail blocks progress. Offer short options when possible. Wait for their answer before continuing.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' }, description: 'Optional quick answers.' },
        placeholder: { type: 'string', description: 'Optional hint for free-text answers.' },
      },
      required: ['question'],
      additionalProperties: false,
    },
  },
  {
    name: 'remember',
    description: 'Save a short, durable fact about the user or their preferences to Skyfall\'s local memory (e.g. "Uses Notepad for quick notes"). Only when the user asks you to remember something or states a lasting preference.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'finish',
    description: 'End the task. Call this exactly once when the request is complete or cannot be completed. summary is what you tell the user (in their language): what happened, what you verified, and anything left to do. Never claim something was done without checking.',
    parameters: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        summary: { type: 'string' },
      },
      required: ['success', 'summary'],
      additionalProperties: false,
    },
  },
];

export const TOOL_LABELS: Record<string, string> = {
  look: 'Looked at the screen',
  update_plan: 'Updated the plan',
  annotate: 'Drew guidance',
  click: 'Clicked',
  type_text: 'Typed',
  press_keys: 'Pressed keys',
  scroll: 'Scrolled',
  drag: 'Dragged',
  hover: 'Moved pointer',
  open: 'Opened',
  wait: 'Waited',
  ask_user: 'Asked the user',
  remember: 'Saved a memory',
  finish: 'Finished',
};
