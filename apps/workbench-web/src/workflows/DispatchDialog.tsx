import * as SecureRandom from "effect/crypto/SecureRandom";
import { useRef, useState, type FormEvent } from "react";

import type { WorkflowVersionRecord } from "../../../../packages/workbench-contracts/src/workflow/types";
import { ProductModal } from "../product-shell/ProductModal";

export interface DispatchSubmission {
  requestId: string;
  workflowId: string;
  versionNumber: number;
  values: Record<string, string | File>;
}

export function DispatchDialog({
  version,
  tasks,
  onSubmit,
  onClose,
}: {
  version: WorkflowVersionRecord;
  tasks: readonly { id: string; title: string; statusLabel: string }[];
  onSubmit: (input: DispatchSubmission) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string>();
  const [submitted, setSubmitted] = useState(false);
  const pending = useRef<DispatchSubmission | null>(null);
  const submitting = useRef(false);
  function close() {
    if (submitting.current) return;
    if (!dirty || window.confirm("有未派发的输入，确定放弃并关闭？")) onClose();
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || submitted) return;
    const data = new FormData(event.currentTarget);
    if (!pending.current) {
      const values: DispatchSubmission["values"] = {};
      for (const field of version.inputFields) {
        const value = data.get(field.key);
        if (field.required && (value instanceof File ? !value.size : !String(value ?? "").trim())) {
          setError(`请填写${field.label}。`);
          return;
        }
        if (value !== null) values[field.key] = value;
      }
      pending.current = {
        requestId: SecureRandom.uuidV4Unsafe(),
        workflowId: version.workflowId,
        versionNumber: version.versionNumber,
        values,
      };
    }
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await onSubmit(pending.current);
      setSubmitted(true);
      setDirty(false);
    } catch {
      setError("派发结果尚未确认。输入已保留，重试会沿用同一请求编号。");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <ProductModal title={`派发${version.name}`} onClose={close} className="product-dispatch-modal">
      <p className="product-muted">
        使用{version.name} v{version.versionNumber}。每次填写本次输入，提交后创建独立任务。
      </p>
      <form onSubmit={submit} onChange={() => setDirty(true)}>
        <fieldset disabled={busy || Boolean(pending.current)}>
          <legend>本次输入</legend>
          {version.inputFields.map((field) => (
            <label key={field.key}>
              {field.label}
              {field.required ? " *" : ""}
              {field.kind === "longText" ? (
                <textarea
                  name={field.key}
                  required={field.required}
                  rows={3}
                  placeholder={field.description}
                />
              ) : (
                <input
                  name={field.key}
                  type={field.kind === "file" ? "file" : "text"}
                  required={field.required}
                  placeholder={field.description}
                />
              )}
            </label>
          ))}
        </fieldset>
        <section className="product-dispatch-tasks">
          <h3>同一版本的已有任务</h3>
          {tasks.length ? (
            <table>
              <thead>
                <tr>
                  <th scope="col">任务</th>
                  <th scope="col">岗位</th>
                  <th scope="col">状态</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map((task) => (
                  <tr key={task.id}>
                    <td>#{task.id}</td>
                    <td>{task.title}</td>
                    <td>{task.statusLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="product-muted">此版本尚未派发任务。</p>
          )}
        </section>
        {error && (
          <p className="product-error" role="alert">
            {error}
          </p>
        )}
        {submitted && <p role="status">派发已提交。</p>}
        <footer className="product-title-row">
          <small>提交后打开新任务的根节点会话。</small>
          <div className="product-actions">
            <button className="product-button" type="button" disabled={busy} onClick={close}>
              取消
            </button>
            <button
              className="product-button product-primary"
              type="submit"
              disabled={busy || submitted}
            >
              {submitted
                ? "已派发"
                : busy
                  ? "派发中…"
                  : pending.current
                    ? "重试原派发"
                    : "派发并运行"}
            </button>
          </div>
        </footer>
      </form>
    </ProductModal>
  );
}
