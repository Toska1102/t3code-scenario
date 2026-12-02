import type { SaveRolePromptRequest } from "@t3tools/contracts/workbenchOrganization";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { useRef, useState, type RefObject } from "react";
import { useCopy } from "../../../src/i18n/LanguageProvider";
import { ProductModal } from "../../../src/product-shell/ProductModal";
import { GoalMarkdown } from "../../../src/projects/GoalMarkdown";
import { isOrganizationHttpError, type OrganizationHttpError } from "./organizationClient.ts";

type RolePromptFieldProps = {
  value: string;
  published: boolean;
  revision: number;
  disabled: boolean;
  onSave: (input: SaveRolePromptRequest) => Promise<void>;
};

function PromptPreview({ text }: { text: string }) {
  const t = useCopy();
  return text ? (
    <GoalMarkdown text={text} />
  ) : (
    <p className="product-muted">{t("尚无岗位提示词。", "No role prompt yet.")}</p>
  );
}

export function RolePromptField(props: RolePromptFieldProps) {
  const t = useCopy();
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  return (
    <section className="organization-prompt" aria-label={t("岗位提示词", "Role prompt")}>
      <div className="product-title-row">
        <h3>{t("岗位提示词", "Role prompt")}</h3>
        <button
          className="product-button"
          type="button"
          ref={opener}
          disabled={props.disabled}
          aria-label={t("打开岗位提示词", "Open role prompt")}
          onClick={() => setOpen(true)}
        >
          {t("展开", "Expand")}
        </button>
      </div>
      <div className="organization-prompt-preview">
        <PromptPreview text={props.value} />
      </div>
      {open && <RolePromptDialog {...props} opener={opener} onClose={() => setOpen(false)} />}
    </section>
  );
}

function RolePromptDialog({
  value,
  published,
  revision,
  onSave,
  onClose,
  opener,
}: RolePromptFieldProps & { onClose: () => void; opener: RefObject<HTMLButtonElement | null> }) {
  const t = useCopy();
  const title = t("岗位提示词", "Role prompt");
  const [fullscreen, setFullscreen] = useState(false);
  const [edit, setEdit] = useState<{
    prompt: string;
    expectedRevision: number;
    requestId?: string;
  }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState<OrganizationHttpError>();

  function cancelEdit() {
    setEdit(undefined);
    setConflict(undefined);
    setError(undefined);
  }

  async function save() {
    if (!edit) return;
    const request = { ...edit, requestId: edit.requestId ?? SecureRandom.uuidV4Unsafe() };
    setEdit(request);
    setError(undefined);
    setSaving(true);
    try {
      await onSave(request);
      cancelEdit();
    } catch (cause) {
      if (isOrganizationHttpError(cause) && cause.code === "prompt_conflict") {
        setConflict(cause);
      } else {
        setError(
          cause instanceof Error
            ? cause.message
            : t("提示词保存失败。", "Could not save the prompt."),
        );
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <ProductModal
      title={title}
      className={fullscreen ? "role-prompt-modal role-prompt-fullscreen" : "role-prompt-modal"}
      onClose={onClose}
      returnFocus={opener}
      dismissDisabled={saving}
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
            value={edit.prompt}
            readOnly={saving}
            onChange={(event) =>
              setEdit({ prompt: event.target.value, expectedRevision: edit.expectedRevision })
            }
          />
        ) : (
          <PromptPreview text={value} />
        )}
        {conflict && (
          <section>
            <p className="product-error" role="alert">
              {conflict.currentPrompt === undefined
                ? t(
                    "此岗位已从当前组织修订移除。",
                    "This role is absent from the current organization revision.",
                  )
                : t(
                    "岗位提示词已被其他保存修改。请查看最新内容后再保存。",
                    "The role prompt changed. Review the latest text before saving again.",
                  )}
            </p>
            {conflict.currentPrompt !== undefined &&
              conflict.currentRevision !== undefined &&
              edit && (
                <>
                  <h3>{t("最新保存的提示词", "Latest saved prompt")}</h3>
                  <PromptPreview text={conflict.currentPrompt} />
                  <button
                    className="product-button"
                    type="button"
                    onClick={() => {
                      setEdit({ prompt: edit.prompt, expectedRevision: conflict.currentRevision! });
                      setConflict(undefined);
                    }}
                  >
                    {t("基于最新修订继续编辑", "Continue editing against the latest revision")}
                  </button>
                </>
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
        {edit && !published && (
          <span className="product-muted">
            {t(
              "新岗位的提示词随组织草稿发布。",
              "This new role’s prompt is published with the organization draft.",
            )}
          </span>
        )}
        {edit && (
          <button className="product-button" type="button" disabled={saving} onClick={cancelEdit}>
            {t("取消编辑", "Cancel editing")}
          </button>
        )}
        <button
          className="product-button product-primary"
          type="button"
          disabled={saving || conflict !== undefined}
          onClick={edit ? save : () => setEdit({ prompt: value, expectedRevision: revision })}
        >
          {edit ? (saving ? t("保存中…", "Saving…") : t("保存", "Save")) : t("编辑", "Edit")}
        </button>
      </footer>
    </ProductModal>
  );
}
