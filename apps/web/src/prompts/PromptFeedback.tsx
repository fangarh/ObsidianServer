import { useState } from "react";
import { changePrompt } from "./api";
import type { Change } from "./api";

const errors: Record<number, string> = {
  400: "Проверьте введённые данные.",
  401: "Войдите снова.",
  403: "У вас нет права на это действие.",
  404: "Промпт или проект недоступен.",
  409: "Состояние промпта изменилось. Проверьте обновлённую историю.",
  422: "Проверьте, что этот пользователь доступен в выбранной области.",
};

export function usePromptChange(onRefresh: () => void) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();

  async function submit(change: Change, success: string) {
    setPending(true);
    setMessage(undefined);
    try {
      const { status, receipt } = await changePrompt(change);
      if (status === 201 || status === 204) {
        setMessage({ error: false, text: success });
        onRefresh();
        return { receipt };
      }
      setMessage({ error: true, text: errors[status] ?? "Не удалось сохранить изменение." });
      if ([401, 403, 404, 409].includes(status)) onRefresh();
    } catch {
      setMessage({ error: true, text: "Не удалось сохранить изменение. Проверьте соединение." });
    } finally {
      setPending(false);
    }
  }

  return { pending, submit, feedback: message ? <p role={message.error ? "alert" : "status"}>{message.text}</p> : null };
}

export function PromptLoadError({ status, onRefresh }: { status: number; onRefresh: () => void }) {
  return (
    <div>
      <p role="alert">{errors[status] ?? "Не удалось загрузить промпты."}</p>
      <button type="button" className="open-catalog" onClick={onRefresh}>Обновить</button>
    </div>
  );
}
