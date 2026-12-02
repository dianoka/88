const { Keyboard } = require("vk-io");

function textButton(label, command, payload = {}, color = Keyboard.SECONDARY_COLOR) {
  return Keyboard.textButton({
    label,
    color,
    payload:{ command, ...payload }
  });
}

function mainMenuKeyboard(isAdmin = false) {
  const rows = [
    [
      textButton("Устройства", "devices", {}, Keyboard.PRIMARY_COLOR),
      textButton("Сценарии", "scenarios", {}, Keyboard.PRIMARY_COLOR)
    ],
    [
      textButton("Свет", "lights"),
      textButton("Температура", "temperature")
    ],
    [
      textButton("Датчики", "sensors"),
      textButton("События", "events")
    ],
    [textButton("Статус дома", "status")]
  ];
  if (isAdmin) rows.push([textButton("Пользователи", "users")]);
  rows.push([textButton("Помощь", "help")]);
  rows.push([textButton("Главное меню", "menu")]);
  return Keyboard.keyboard(rows).oneTime(false);
}

function actionKeyboard(rows) {
  const buttons = rows.map(row => row.map(({ label, command, payload, color }) =>
    textButton(label, command, payload, color)
  ));
  buttons.push([textButton("Главное меню", "menu")]);
  return Keyboard.keyboard(buttons).oneTime(false);
}

function confirmationKeyboard(confirmationId) {
  return Keyboard.keyboard([[
    textButton("Подтвердить", "confirm", { confirmationId }, Keyboard.POSITIVE_COLOR),
    textButton("Отмена", "cancel", { confirmationId }, Keyboard.NEGATIVE_COLOR)
  ]]).oneTime(true);
}

module.exports = { mainMenuKeyboard, actionKeyboard, confirmationKeyboard };
