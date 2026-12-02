import * as SecureRandom from "effect/crypto/SecureRandom";
import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useCopy } from "../../../src/i18n/LanguageProvider";
import { ProductModal } from "../../../src/product-shell/ProductModal";
import { GoalMarkdown } from "../../../src/projects/GoalMarkdown";
import { isOrganizationHttpError } from "./organizationClient.ts";

type FieldRequest = { expectedRevision: number; requestId: string };

type OrganizationTextFieldProps = {
  kind: "prompt" | "memory";
  value: string;
  revision: number;
  disabled: boolean;
  saving: boolean;
  onSave: (request: FieldRequest, value: string) => Promise<void>;
  details?: ReactNode;
  withdrawal?:
    | {
        commit: (request: FieldRequest) => Promise<void>;
        readLatest: () => Promise<void>;
      }
    | undefined;
};

function FieldPreview({ text, empty }: { text: string; empty: string }) {
  return text ? <GoalMarkdown text={text} /> : <p className="product-muted">{empty}</p>;
}

export function OrganizationTextField(props: OrganizationTextFieldProps) {
  const t = useCopy();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const memory = props.kind === "memory";
  const title = memory ? t("岗位记忆", "Role memory") : t("岗位提示词", "Role prompt");
  const empty = memory
    ? t("尚无有效岗位记忆。", "No active role memory.")
    : t("尚无岗位提示词。", "No role prompt yet.");
  return (
    <section className="organization-prompt" aria-label={title}>
      <div className="product-title-row">
        <h3>{title}</h3>
        <button
          className="product-button"
          type="button"
          ref={opener}
          disabled={props.disabled || props.saving}
          aria-label={
            memory ? t("打开岗位记忆", "Open role memory") : t("打开岗位提示词", "Open role prompt")
          }
          onClick={() => setOpen(true)}
        >
          {t("展开", "Expand")}
        </button>
      </div>
      <div className="organization-prompt-preview">
        <FieldPreview text={props.value} empty={empty} />
      </div>
      {open && (
        <OrganizationTextDialog
          {...props}
          title={title}
          empty={empty}
          opener={opener}
          onClose={() => setOpen(false)}
        />
      )}
    </section>
  );
}

function OrganizationTextDialog({
  kind,
  value,
  revision,
  saving,
  onSave,
  details,
  withdrawal,
  title,
  empty,
  onClose,
  opener,
}: OrganizationTextFieldProps & {
  title: string;
  empty: string;
  onClose: () => void;
  opener: RefObject<HTMLButtonElement | null>;
}) {
  const t = useCopy();
  const [fullscreen, setFullscreen] = useState(false);
  const [edit, setEdit] = useState<{
    value: string;
    expectedRevision: number;
    requestId?: string;
  }>();
  const [withdrawRequest, setWithdrawRequest] = useState<FieldRequest>();
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState<{
    revision: number;
    value: string | null | undefined;
  }>();
  const busy = saving || refreshing;
  const memory = kind === "memory";

  function cancelEdit() {
    setEdit(undefined);
    setConflict(undefined);
    setError(undefined);
  }

  async function commit() {
    if (busy) return;
    setError(undefined);
    try {
      if (edit) {
        const request = {
          expectedRevision: edit.expectedRevision,
          requestId: edit.requestId ?? SecureRandom.uuidV4Unsafe(),
        };
        setEdit({ ...edit, requestId: request.requestId });
        await onSave(request, edit.value);
      } else if (withdrawal) {
        const request =
          withdrawRequest?.expectedRevision === revision
            ? withdrawRequest
            : { expectedRevision: revision, requestId: SecureRandom.uuidV4Unsafe() };
        setWithdrawRequest(request);
        await withdrawal.commit(request);
        setWithdrawRequest(undefined);
      }
      cancelEdit();
    } catch (cause) {
      if (
        isOrganizationHttpError(cause) &&
        cause.currentRevision !== undefined &&
        cause.code === (memory ? "memory_conflict" : "prompt_conflict")
      ) {
        setConflict({
          revision: cause.currentRevision,
          value: memory ? cause.currentMemory : cause.currentPrompt,
        });
      } else {
        setError(
          cause instanceof Error
            ? cause.message
            : t("保存失败，请重试。", "Could not save. Try again."),
        );
      }
    }
  }

  async function readLatest() {
    if (!withdrawal) return;
    setRefreshing(true);
    try {
      await withdrawal.readLatest();
      setWithdrawRequest(undefined);
      cancelEdit();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : t("读取最新修订失败，请重试。", "Could not load the latest revision. Try again."),
      );
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <ProductModal
      title={title}
      className={fullscreen ? "role-prompt-modal role-prompt-fullscreen" : "role-prompt-modal"}
      onClose={onClose}
      returnFocus={opener}
      dismissDisabled={busy}
      headerActions={
        <button
          className="product-button"
          type="button"
          aria-pressed={fullscreen}
          onClick={() => setFullscreen(!fullscreen)}
        >
          {fullscreen ? t("退出全屏", "Exit full screen") : t("全屏", "Full screen")}
        </button>
      }
    >
      <div className="role-prompt-content">
        {edit ? (
          <textarea
            aria-label={title}
            autoFocus
            value={edit.value}
            readOnly={busy}
            onChange={(event) =>
              setEdit({ value: event.target.value, expectedRevision: edit.expectedRevision })
            }
          />
        ) : (
          <>
            <FieldPreview text={value} empty={empty} />
            {details}
          </>
        )}
        {conflict && (
          <section>
            <p className="product-error" role="alert">
              {memory
                ? t(
                    "岗位记忆已变更。请查看最新内容。",
                    "Role memory changed. Review the latest text.",
                  )
                : conflict.value === undefined
                  ? t(
                      "此岗位已从当前组织修订移除。",
                      "This role is absent from the current organization revision.",
                    )
                  : t(
                      "岗位提示词已被其他保存修改。请查看最新内容后再保存。",
                      "The role prompt changed. Review the latest text before saving again.",
                    )}
            </p>
            {conflict.value !== undefined && edit && (
              <>
                <h3>
                  {memory
                    ? t("最新保存的记忆", "Latest saved memory")
                    : t("最新保存的提示词", "Latest saved prompt")}
                </h3>
                <FieldPreview text={conflict.value ?? ""} empty={empty} />
                <button
                  className="product-button"
                  type="button"
                  onClick={() => {
                    setEdit({ value: edit.value, expectedRevision: conflict.revision });
                    setConflict(undefined);
                  }}
                >
                  {t("基于最新修订继续编辑", "Continue editing against the latest revision")}
                </button>
              </>
            )}
            {!edit && withdrawal && (
              <button className="product-button" type="button" disabled={busy} onClick={readLatest}>
                {t("读取最新记忆", "Load latest memory")}
              </button>
            )}
          </section>
        )}
        {error && (
          <p className="product-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <footer className="product-actions">
        {edit && (
          <button className="product-button" type="button" disabled={busy} onClick={cancelEdit}>
            {t("取消编辑", "Cancel editing")}
          </button>
        )}
        {!edit && withdrawal && (
          <button
            className="product-button"
            type="button"
            disabled={busy || conflict !== undefined}
            onClick={commit}
          >
            {t("撤回当前修订", "Withdraw current revision")}
          </button>
        )}
        <button
          className="product-button product-primary"
          type="button"
          disabled={busy || conflict !== undefined}
          onClick={edit ? commit : () => setEdit({ value, expectedRevision: revision })}
        >
          {edit ? (saving ? t("保存中…", "Saving…") : t("保存", "Save")) : t("编辑", "Edit")}
        </button>
      </footer>
    </ProductModal>
  );
}
