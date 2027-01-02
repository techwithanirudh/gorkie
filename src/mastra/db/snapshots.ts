import type { WorkflowsStorage } from '@mastra/core/storage';
import { z } from 'zod';
import { database as config } from '../config';

const textTable = '__gorkieTexts';
const textRef = '__gorkieText';

const packedSchema = z.object({ [textTable]: z.array(z.string()) });
const refSchema = z.strictObject({ [textRef]: z.number() });

// A suspended run repeats every viewed image about ten times: in each buffered
// step, its tool results and the last request. Saving each long text once keeps
// a save, and what a resume loads, near the size of the images themselves.
export function packSnapshot<T extends object>(snapshot: T): T {
  const texts = new Map<string, number>();
  const packed = JSON.parse(
    JSON.stringify(snapshot, (_key, value: unknown) => {
      if (
        typeof value !== 'string' ||
        value.length < config.sharedTextMinChars
      ) {
        return value;
      }
      const index = texts.get(value) ?? texts.size;
      texts.set(value, index);
      return { [textRef]: index };
    })
  );
  if (texts.size > 0) {
    packed[textTable] = [...texts.keys()];
  }
  return packed;
}

function restoreTexts({
  texts,
  value,
}: {
  texts: string[];
  value: object;
}): void {
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const index = refSchema.safeParse(entry).data?.[textRef];
    if (index === undefined) {
      restoreTexts({ texts, value: entry });
    } else {
      Reflect.set(value, key, texts[index]);
    }
  }
}

// Changes the snapshot it is given. One saved before packing has no table and
// stays as it is.
export function unpackSnapshot<T>(snapshot: T): T {
  const texts = packedSchema.safeParse(snapshot).data?.[textTable];
  if (texts && typeof snapshot === 'object' && snapshot !== null) {
    Reflect.deleteProperty(snapshot, textTable);
    restoreTexts({ texts, value: snapshot });
  }
  return snapshot;
}

export function packWorkflowSnapshots(workflows: WorkflowsStorage): void {
  const persist = workflows.persistWorkflowSnapshot.bind(workflows);
  workflows.persistWorkflowSnapshot = (args) =>
    persist({ ...args, snapshot: packSnapshot(args.snapshot) });

  const load = workflows.loadWorkflowSnapshot.bind(workflows);
  workflows.loadWorkflowSnapshot = async (args) =>
    unpackSnapshot(await load(args));

  const getRun = workflows.getWorkflowRunById.bind(workflows);
  workflows.getWorkflowRunById = async (args) => {
    const run = await getRun(args);
    unpackSnapshot(run?.snapshot);
    return run;
  };

  const listRuns = workflows.listWorkflowRuns.bind(workflows);
  workflows.listWorkflowRuns = async (args) => {
    const listed = await listRuns(args);
    for (const { snapshot } of listed.runs) {
      unpackSnapshot(snapshot);
    }
    return listed;
  };

  const updateState = workflows.updateWorkflowState.bind(workflows);
  workflows.updateWorkflowState = async (args) =>
    unpackSnapshot(await updateState(args));

  // The table of texts is not part of the context this returns.
  const updateResults = workflows.updateWorkflowResults.bind(workflows);
  workflows.updateWorkflowResults = async (args) => {
    const context = await updateResults(args);
    const saved = await workflows.loadWorkflowSnapshot(args);
    return saved?.context ?? context;
  };
}
