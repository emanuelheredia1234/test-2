import { useState, type FormEvent } from 'react';
import type { Task, TaskKind } from '../../../../shared/types';
import { TASK_KINDS } from '../../../../shared/types';
import type { TaskPatch } from '../../lib/api';
import { Field, Select, TextArea, TextInput } from '../ui/Field';
import { Segmented } from '../ui/Segmented';
import { fromLocalInput, nearestPreset, PRIORITY_PRESETS, TASK_KIND_LABEL, toLocalInput } from './workLogic';

export interface TaskFormValues {
  title: string;
  description: string;
  kind: TaskKind;
  priority: number;
  notBefore: string | null;
}

const PRIORITY_OPTIONS = PRIORITY_PRESETS.map((p) => ({ value: String(p.value), label: p.label }));

/** Validation messages for the task form (null when fine). */
export function validateTask(v: { title: string; description: string }): { title: string | null; description: string | null } {
  const title = v.title.trim();
  return {
    title: !title ? 'Give the task a title.' : title.length > 200 ? 'Keep the title under 200 characters.' : null,
    description: v.description.length > 10_000 ? 'Keep the instructions under 10,000 characters.' : null,
  };
}

/** Only the fields that changed, for PATCH. */
export function taskPatch(before: Task, v: TaskFormValues): TaskPatch {
  const patch: TaskPatch = {};
  if (v.title.trim() !== before.title) patch.title = v.title.trim();
  if (v.description !== before.description) patch.description = v.description;
  if (v.kind !== before.kind) patch.kind = v.kind;
  if (v.priority !== before.priority) patch.priority = v.priority;
  if ((v.notBefore ?? null) !== (before.notBefore ?? null)) patch.notBefore = v.notBefore;
  return patch;
}

/**
 * Add/edit a task: title, instructions, kind, priority (four plain-language levels) and an optional
 * "not before" time. Submits through `onSubmit`; the caller shows the buttons (form id `formId`).
 */
export function TaskForm({
  formId,
  task,
  onSubmit,
}: {
  formId: string;
  task?: Task | null;
  onSubmit: (values: TaskFormValues) => void;
}) {
  const [title, setTitle] = useState(task?.title ?? '');
  const [description, setDescription] = useState(task?.description ?? '');
  const [kind, setKind] = useState<TaskKind>(task?.kind ?? 'other');
  // Editing keeps the exact stored priority unless the owner picks a level.
  const [priority, setPriority] = useState<number>(task?.priority ?? 80);
  const [when, setWhen] = useState(toLocalInput(task?.notBefore ?? null));
  const [touched, setTouched] = useState(false);
  const errors = validateTask({ title, description });
  const whenError = when && !fromLocalInput(when) ? 'Pick a valid date and time.' : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (errors.title || errors.description || whenError) return;
    onSubmit({ title: title.trim(), description, kind, priority, notBefore: fromLocalInput(when) });
  };

  return (
    <form id={formId} className="flex flex-col gap-4" onSubmit={submit} noValidate>
      <Field label="Title" error={touched ? errors.title : null}>
        {(p) => (
          <TextInput
            {...p}
            value={title}
            maxLength={200}
            placeholder="Reply to comments on the Reddit post"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={() => setTouched(true)}
            autoFocus={!task}
          />
        )}
      </Field>
      <Field label="Instructions" optional hint="What to do, where, and what done looks like. The agent reads this before it starts." error={errors.description}>
        {(p) => (
          <TextArea
            {...p}
            rows={5}
            value={description}
            maxLength={10_000}
            placeholder="Find the three newest comments, answer each one helpfully, and link the free calendar only if someone asks."
            onChange={(e) => setDescription(e.target.value)}
          />
        )}
      </Field>
      <div className="flex flex-col gap-1.5">
        <span id={`${formId}-priority`} className="text-sm font-medium text-ink">
          Priority
        </span>
        <Segmented
          label="Priority"
          value={String(nearestPreset(priority))}
          options={PRIORITY_OPTIONS}
          onChange={(v) => setPriority(Number(v))}
          className="w-full"
        />
        <p className="text-sm text-ink-3">Higher priority runs sooner. Urgent goes to the front of the line.</p>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Kind of work" optional>
          {(p) => (
            <Select {...p} value={kind} onChange={(e) => setKind(e.target.value as TaskKind)}>
              {TASK_KINDS.map((k) => (
                <option key={k} value={k}>
                  {TASK_KIND_LABEL[k]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Not before" optional hint="Leave empty to start when it is next in line." error={whenError}>
          {(p) => <TextInput {...p} type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />}
        </Field>
      </div>
    </form>
  );
}
