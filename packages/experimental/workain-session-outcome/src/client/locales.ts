/** `workainOutcome` namespace dictionaries for the session-header outcome control. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'workainOutcome'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'action.label': '任务结果',
  'state.open': '标记为已解决',
  'state.solved': '已解决',
  'state.not_solved': '未解决',
  'source.idle_rule': '因长时间无活动自动判定为已解决',
  'source.admin': '由组织管理员标记',
  'menu.solved': '已解决',
  'menu.not_solved': '未解决',
  'menu.clear': '清除标记',
  'error.admin_marked': '组织管理员已作出判定，只有管理员可以修改',
  'error.failed': '无法保存：{message}',
}

/** Dictionary keys. */
export type OutcomeKey = keyof typeof zh

/** English dictionary. */
export const en: Record<OutcomeKey, string> = {
  'action.label': 'Task outcome',
  'state.open': 'Mark solved',
  'state.solved': 'Solved',
  'state.not_solved': 'Not solved',
  'source.idle_rule': 'Marked solved automatically after a period without activity',
  'source.admin': 'Marked by an organization admin',
  'menu.solved': 'Solved',
  'menu.not_solved': 'Not solved',
  'menu.clear': 'Clear mark',
  'error.admin_marked': 'An organization admin decided this session; only an admin can change it',
  'error.failed': 'Could not save: {message}',
}

/** Japanese dictionary. */
export const ja: Record<OutcomeKey, string> = {
  'action.label': 'タスクの結果',
  'state.open': '解決済みにする',
  'state.solved': '解決済み',
  'state.not_solved': '未解決',
  'source.idle_rule': '一定期間操作がなかったため自動で解決済みになりました',
  'source.admin': '組織の管理者が設定しました',
  'menu.solved': '解決済み',
  'menu.not_solved': '未解決',
  'menu.clear': 'マークを解除',
  'error.admin_marked': '組織の管理者が判定済みです。変更できるのは管理者だけです',
  'error.failed': '保存できませんでした: {message}',
}

/** German dictionary. */
export const de: Record<OutcomeKey, string> = {
  'action.label': 'Ergebnis der Aufgabe',
  'state.open': 'Als gelöst markieren',
  'state.solved': 'Gelöst',
  'state.not_solved': 'Nicht gelöst',
  'source.idle_rule': 'Nach längerer Inaktivität automatisch als gelöst markiert',
  'source.admin': 'Von einer Organisationsadministration markiert',
  'menu.solved': 'Gelöst',
  'menu.not_solved': 'Nicht gelöst',
  'menu.clear': 'Markierung entfernen',
  'error.admin_marked': 'Die Organisationsadministration hat entschieden; nur sie kann das ändern',
  'error.failed': 'Speichern fehlgeschlagen: {message}',
}

/** Spanish dictionary. */
export const es: Record<OutcomeKey, string> = {
  'action.label': 'Resultado de la tarea',
  'state.open': 'Marcar como resuelta',
  'state.solved': 'Resuelta',
  'state.not_solved': 'No resuelta',
  'source.idle_rule': 'Marcada como resuelta automáticamente tras un periodo sin actividad',
  'source.admin': 'Marcada por un administrador de la organización',
  'menu.solved': 'Resuelta',
  'menu.not_solved': 'No resuelta',
  'menu.clear': 'Quitar marca',
  'error.admin_marked': 'Un administrador de la organización decidió esta sesión; solo un administrador puede cambiarla',
  'error.failed': 'No se pudo guardar: {message}',
}

/** French dictionary. */
export const fr: Record<OutcomeKey, string> = {
  'action.label': 'Résultat de la tâche',
  'state.open': 'Marquer comme résolue',
  'state.solved': 'Résolue',
  'state.not_solved': 'Non résolue',
  'source.idle_rule': 'Marquée résolue automatiquement après une période sans activité',
  'source.admin': 'Marquée par un administrateur de l’organisation',
  'menu.solved': 'Résolue',
  'menu.not_solved': 'Non résolue',
  'menu.clear': 'Retirer la marque',
  'error.admin_marked': 'Un administrateur de l’organisation a tranché ; seul un administrateur peut changer cela',
  'error.failed': 'Enregistrement impossible : {message}',
}

/** Portuguese dictionary. */
export const pt: Record<OutcomeKey, string> = {
  'action.label': 'Resultado da tarefa',
  'state.open': 'Marcar como resolvida',
  'state.solved': 'Resolvida',
  'state.not_solved': 'Não resolvida',
  'source.idle_rule': 'Marcada como resolvida automaticamente após um período sem atividade',
  'source.admin': 'Marcada por um administrador da organização',
  'menu.solved': 'Resolvida',
  'menu.not_solved': 'Não resolvida',
  'menu.clear': 'Remover marca',
  'error.admin_marked': 'Um administrador da organização decidiu esta sessão; só um administrador pode alterá-la',
  'error.failed': 'Não foi possível salvar: {message}',
}

/** Russian dictionary. */
export const ru: Record<OutcomeKey, string> = {
  'action.label': 'Результат задачи',
  'state.open': 'Отметить решённой',
  'state.solved': 'Решена',
  'state.not_solved': 'Не решена',
  'source.idle_rule': 'Отмечена решённой автоматически после периода без активности',
  'source.admin': 'Отметил администратор организации',
  'menu.solved': 'Решена',
  'menu.not_solved': 'Не решена',
  'menu.clear': 'Снять отметку',
  'error.admin_marked': 'Решение принял администратор организации; изменить его может только администратор',
  'error.failed': 'Не удалось сохранить: {message}',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Session-header task outcome control copy. */
    workainOutcome: OutcomeKey
  }
}
