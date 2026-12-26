/** `goal` namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'phase.active': '进行中的目标',
  'phase.active.disarmed': '待继续的目标',
  'phase.paused': '已暂停的目标',
  'phase.blocked': '受阻的目标',
  'objective.aria': '目标内容',
  'commandInput.aria': '指令输入',
  'action.save': '保存目标',
  'action.cancel': '取消编辑',
  'action.pause': '暂停目标',
  'action.resume': '恢复目标',
  'action.edit': '编辑目标',
  'action.clear': '清除目标',
  'action.continue': '继续',
  'reason.round-limit': '轮次已用完。',
  'reason.rights-missing': '不知道是谁设置了此目标，因此它没有任何权限。',
  'reason.unanswered-request': '需要有人回答，但当时无人能回答。请在聊天中回答。',
} satisfies Record<string, string>

/** The goal namespace key union. */
export type GoalKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'phase.active': 'Ongoing Goal',
  'phase.active.disarmed': 'Inactive Goal',
  'phase.paused': 'Paused Goal',
  'phase.blocked': 'Blocked Goal',
  'objective.aria': 'Goal objective',
  'commandInput.aria': 'Command input',
  'action.save': 'Save goal',
  'action.cancel': 'Cancel edit',
  'action.pause': 'Pause goal',
  'action.resume': 'Resume goal',
  'action.edit': 'Edit goal',
  'action.clear': 'Clear goal',
  'action.continue': 'Continue',
  'reason.round-limit': 'All rounds are used up.',
  'reason.rights-missing': 'It is not known who set this goal, so it has no rights.',
  'reason.unanswered-request': 'An answer was needed that nobody could give. Answer in the chat.',
} satisfies Record<GoalKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'phase.active': '進行中の目標',
  'phase.active.disarmed': '非アクティブな目標',
  'phase.paused': '一時停止中の目標',
  'phase.blocked': 'ブロックされた目標',
  'objective.aria': '目標の目的',
  'commandInput.aria': 'コマンド入力',
  'action.save': '目標を保存',
  'action.cancel': '編集をキャンセル',
  'action.pause': '目標を一時停止',
  'action.resume': '目標を再開',
  'action.edit': '目標を編集',
  'action.clear': '目標をクリア',
  'action.continue': '続ける',
  'reason.round-limit': 'ラウンドを使い切りました。',
  'reason.rights-missing': 'この目標を設定した人が不明なため、権限がありません。',
  'reason.unanswered-request': '必要な回答を誰も返せませんでした。チャットで回答してください。',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'phase.active': 'Meta en curso',
  'phase.active.disarmed': 'Meta inactiva',
  'phase.paused': 'Objetivo en pausa',
  'phase.blocked': 'Meta bloqueada',
  'objective.aria': 'Objetivo de meta',
  'commandInput.aria': 'Entrada de comando',
  'action.save': 'Guardar gol',
  'action.cancel': 'Cancelar edición',
  'action.pause': 'Pausar objetivo',
  'action.resume': 'Reanudar objetivo',
  'action.edit': 'Editar objetivo',
  'action.clear': 'Objetivo claro',
  'action.continue': 'Continuar',
  'reason.round-limit': 'Se han agotado todas las rondas.',
  'reason.rights-missing': 'No se sabe quién fijó este objetivo, así que no tiene permisos.',
  'reason.unanswered-request': 'Hacía falta una respuesta que nadie podía dar. Responde en el chat.',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'phase.active': 'Objectif continu',
  'phase.active.disarmed': 'Objectif inactif',
  'phase.paused': 'Objectif suspendu',
  'phase.blocked': 'Objectif bloqué',
  'objective.aria': 'Objectif du but',
  'commandInput.aria': 'Entrée de commande',
  'action.save': "Sauvegarder l'objectif",
  'action.cancel': 'Annuler la modification',
  'action.pause': "Suspendre l'objectif",
  'action.resume': "Reprendre l'objectif",
  'action.edit': "Modifier l'objectif",
  'action.clear': 'Objectif clair',
  'action.continue': 'Continuer',
  'reason.round-limit': 'Tous les tours sont épuisés.',
  'reason.rights-missing': "On ne sait pas qui a défini cet objectif, il n'a donc aucun droit.",
  'reason.unanswered-request': 'Il fallait une réponse que personne ne pouvait donner. Répondez dans le chat.',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'phase.active': 'Fortlaufendes Ziel',
  'phase.active.disarmed': 'Inaktives Ziel',
  'phase.paused': 'Pausiertes Ziel',
  'phase.blocked': 'Blockiertes Ziel',
  'objective.aria': 'Zielziel',
  'commandInput.aria': 'Befehlseingabe',
  'action.save': 'Ziel speichern',
  'action.cancel': 'Bearbeitung abbrechen',
  'action.pause': 'Ziel pausieren',
  'action.resume': 'Ziel fortsetzen',
  'action.edit': 'Ziel bearbeiten',
  'action.clear': 'Klares Ziel',
  'action.continue': 'Fortsetzen',
  'reason.round-limit': 'Alle Runden sind aufgebraucht.',
  'reason.rights-missing': 'Es ist nicht bekannt, wer dieses Ziel gesetzt hat, daher hat es keine Rechte.',
  'reason.unanswered-request': 'Es fehlte eine Antwort, die niemand geben konnte. Antworte im Chat.',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'phase.active': 'Текущая цель',
  'phase.active.disarmed': 'Неактивная цель',
  'phase.paused': 'Приостановленная цель',
  'phase.blocked': 'Заблокированная цель',
  'objective.aria': 'Цель Цель',
  'commandInput.aria': 'Ввод команды',
  'action.save': 'Сохранить цель',
  'action.cancel': 'Отменить редактирование',
  'action.pause': 'Приостановить цель',
  'action.resume': 'Возобновить цель',
  'action.edit': 'Изменить цель',
  'action.clear': 'Четкая цель',
  'action.continue': 'Продолжить',
  'reason.round-limit': 'Все раунды израсходованы.',
  'reason.rights-missing': 'Неизвестно, кто поставил эту цель, поэтому у неё нет прав.',
  'reason.unanswered-request': 'Нужен был ответ, который никто не мог дать. Ответьте в чате.',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'phase.active': 'Meta contínua',
  'phase.active.disarmed': 'Meta inativa',
  'phase.paused': 'Meta pausada',
  'phase.blocked': 'Meta bloqueada',
  'objective.aria': 'Objetivo da meta',
  'commandInput.aria': 'Entrada de comando',
  'action.save': 'Salvar meta',
  'action.cancel': 'Cancelar edição',
  'action.pause': 'Pausar meta',
  'action.resume': 'Retomar meta',
  'action.edit': 'Editar meta',
  'action.clear': 'Objetivo claro',
  'action.continue': 'Continuar',
  'reason.round-limit': 'Todas as rodadas foram usadas.',
  'reason.rights-missing': 'Não se sabe quem definiu esta meta, por isso ela não tem permissões.',
  'reason.unanswered-request': 'Era necessária uma resposta que ninguém podia dar. Responda no chat.',
} satisfies Record<keyof typeof en, string>
