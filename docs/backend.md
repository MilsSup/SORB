# Backend «Резервики»

API поддерживает регистрацию, вход, подтверждение email (пока любым 6-значным кодом без внешнего почтового сервиса), организации, участников, управление ресурсами (группами, ответственными, графиками и исключениями), бронирования с покомпонентным согласованием и исправлением, фоновую отмену по истечении сроков и внутриприложенческие уведомления. Полная спецификация маршрутов доступна в [Swagger UI](http://localhost:3000/swagger) и [OpenAPI](http://localhost:3000/openapi.json).

## Локальная проверка бронирования

Из корня проекта выполните команды для запуска PostgreSQL, обновления схемы и добавления учебной организации.

```powershell
npm.cmd run db:up
npm.cmd run db:deploy
npm.cmd run prisma:generate -w backend
npm.cmd run db:seed -w backend
npm.cmd run dev
```

Откройте [приложение](http://localhost:5173) и войдите с email `demo@rezervika.example` и паролем `Rezervika-dev-2026!`. Сид создаёт три демонстрационные организации («Медиацентр «Кадр»» в `Asia/Barnaul`, «Учебный центр «Спектр»» в `Europe/Moscow` и «Инженерная лаборатория «Вектор»» в `Asia/Novosibirsk`), несколько учётных записей разных ролей (`demo@rezervika.example`, `admin@rezervika.example`, `responsible@rezervika.example`, `staff@rezervika.example`), ресурсы с автоподтверждением и ручным согласованием, индивидуальные графики, исключение, фото карточек и примеры заявок. Повторный запуск seed сохраняет существующие учётные записи и пароли.

Создайте бронирование на будущую дату, выбрав один или несколько ресурсов. Перезагрузите страницу и откройте сохранённую запись. После подтверждения отмены она остаётся в истории со статусом «Отменено», а выбранный интервал освобождается.

## API бронирований

Маршруты требуют сессии. Операции с ресурсами и бронированиями также проверяют членство в организации. Идентификатор организации — UUID, ресурсов и бронирований — целое число.

| Метод и путь | Действие |
| --- | --- |
| `POST /auth/register`, `POST /auth/verify-email` | Регистрация с открытием сессии и подтверждение email (пока любым 6-значным кодом). |
| `GET /auth/me` | Имя, email, `emailVerifiedAt` и UUID пользователя текущей сессии. |
| `GET/PUT /organizations/{org}/schedule` | Рабочий график организации по дням недели. |
| `GET/POST/DELETE /organizations/{org}/groups` | Группы ресурсов организации. |
| `GET/POST/PATCH/DELETE /organizations/{org}/resources` | Ресурсы организации (характеристики, группы, ответственные, индивидуальный график). |
| `POST/GET/PATCH/DELETE /organizations/{org}/resources/{id}/media` | Изображения карточки ресурса (JPEG, PNG, WebP, GIF, обложка и галерея). |
| `GET/POST/DELETE /organizations/{org}/resources/{id}/exceptions` | Исключения доступности (`holiday`, `maintenance`, `repair`, `absence`) с подтверждением при затрагивании броней. |
| `GET /organizations/{org}/bookings` | Сохранённые бронирования, включая отменённые и на исправлении. Необязательные `from` и `to` фильтруют интервал. |
| `GET/POST/PATCH /organizations/{org}/bookings` | Создание, просмотр истории решений и изменение/исправление заявок (для подтверждённых броней создаётся черновик новой версии). |
| `POST /organizations/{org}/bookings/{id}/resources/{resourceId}/decision` | Решение по ресурсу (`APPROVED` / `REJECTED`) с комментарием. |
| `GET /organizations/{org}/approvals` | Очередь согласования и история решений для администраторов и ответственных. |
| `POST /organizations/{org}/bookings/{id}/cancel` | Отмена с телом `{}` или `{"reason":"Причина"}`. |
| `GET/POST /organizations/{org}/notifications` | Список уведомлений в приложении и отметка о прочтении. |

Время передаётся в ISO 8601 с UTC или смещением. Начало должно находиться в будущем, окончание — позже начала. Интервалы, соприкасающиеся только границами, допускаются. PostgreSQL проверяет доступность всего набора в транзакции. Занятый ресурс приводит к ответу `409`.

`requestId` — UUID одной попытки создания. Повтор с тем же UUID и содержимым возвращает ту же запись. При изменении содержимого нужен новый UUID. Отмена доступна автору, текущему ответственному за бронь, владельцу и администраторам организации. Повторная отмена возвращает уже отменённую запись. В таблице сохраняются автор отмены, время и причина.

Новые ресурсы по умолчанию используют автоматическое подтверждение. Ресурсы с `requiresApproval = true` создают ожидающую заявку. Она удерживает время до начала брони или истечения срока согласования организации (по умолчанию 24 часа). Истёкший срок учитывается сервером при чтении, проверке доступности и фоновым обработчиком.

## Первый запрос

Локальный API слушает порт 3000. На странице [Swagger UI](http://localhost:3000/swagger) можно выполнить запросы и посмотреть форматы ответов. Схема доступна в [OpenAPI](http://localhost:3000/openapi.json).

Для входа нужна запись в таблице `users` с email и bcrypt-хэшем пароля. В чистой базе учётные записи появятся после их добавления. Ниже приведён запрос для существующего пользователя из PowerShell.

```powershell
$api = 'http://localhost:3000'
$credential = Get-Credential -Message 'Введите email и пароль пользователя Резервики'
$login = @{ email = $credential.UserName; password = $credential.GetNetworkCredential().Password } | ConvertTo-Json
$session = Invoke-RestMethod "$api/auth/login" -Method Post -ContentType 'application/json' -Body $login
$headers = @{ Authorization = "Bearer $($session.token)" }
Invoke-RestMethod "$api/organizations" -Headers $headers
```

Сессия действует 24 часа. В Swagger введите полученный `token` через **Authorize**. Чтобы завершить текущую сессию досрочно, вызовите `POST /auth/logout` с тем же заголовком.

## Организации и вступление

Все маршруты ниже требуют сессии. В таблице `{org}`, `{user}` и `{request}` обозначают публичные UUID. Права каждого пользователя проверяются в выбранной организации.

| Метод и путь | Действие и условия |
| --- | --- |
| `POST /organizations` | Создать организацию и стать владельцем. Обязательны `name` и часовой пояс IANA в `timezone`, например `Asia/Barnaul`. Необязательны `inn` (10 или 12 цифр) и `discoverable` (по умолчанию `false`). Название и указанный ИНН должны быть уникальны. |
| `GET /organizations` | Свои организации и роль в каждой. |
| `GET /organizations/search?q=...` | Поиск по части названия или ИНН. От трёх символов, до пяти видимых организаций, сначала точные совпадения. |
| `GET /organizations/{org}` | Настройки своей организации и текущая роль. |
| `PATCH /organizations/{org}` | Владелец меняет одно или несколько полей создания. Передача `"inn": null` очищает ИНН. |
| `GET /organizations/{org}/members` | Любой участник организации может увидеть состав, email и роли. |
| `PATCH /organizations/{org}/members/{user}` | Владелец передаёт `{"role":"ADMIN"}` или `{"role":"EMPLOYEE"}` для другого участника. |
| `DELETE /organizations/{org}/members/{user}` | Владелец может исключить администратора или сотрудника. Администратор может исключить сотрудника. При необходимости добавьте `?transferToUserId=UUID`. |
| `POST /organizations/{org}/join-requests` | Пользователь подаёт заявку в открытую для поиска организацию. |
| `GET /organizations/{org}/join-requests` | Владелец или администратор получает список заявок со статусом `PENDING`. |
| `POST /organizations/{org}/join-requests/{request}/decision` | Владелец или администратор передаёт `{"decision":"APPROVED"}` либо `{"decision":"REJECTED"}`. Одобрение даёт роль сотрудника. |
| `POST /organizations/{org}/invitations` | Владелец или администратор передаёт `{"email":"employee@example.com"}`. Ответ содержит токен для передачи адресату и срок действия. |
| `POST /organizations/invitations/accept` | Адресат передаёт `{"token":"..."}` со своей сессией. Приглашение действует семь дней и принимается один раз. Нужен совпадающий email с ранее установленным `emailVerifiedAt`. |

### Что происходит с бронями при исключении

Для исторических записей принято следующее правило. Последнее решение в `booking_approve` определяет, подтверждена ли бронь. Решения сортируются по `created_at`, а при равном времени — по `id`. Значение `is_aprove = true` означает подтверждение.

Будущие подтверждённые брони переходят действующему владельцу или администратору. Когда подходящих получателей несколько, передайте `transferToUserId`. Имя исходного автора восстанавливается по прежней связи `booking.user_id`. Для остальных будущих броней API ставит дату отмены в `membershipCancelledAt`.

Для уже начавшейся и ещё действующей брони в этой организации принято возвращать `409` до её окончания. Если у активной записи участника не указана организация, сначала нужно уточнить её принадлежность. При таком конфликте членство и брони сохраняются.

## Новая база

После настройки `backend/.env` и установки зависимостей выполните команды из корня репозитория.

```powershell
npm.cmd run db:up
npm.cmd run db:deploy
npm.cmd run db:check -w backend
```

Этот же порядок подходит для базы, в которой Prisma ранее применила только `20261005070911_init`. Следующая миграция создаёт 12 таблиц проекта. Затем `20261125000000_organization_membership` добавляет сессии, членство, заявки и приглашения. Для `users` и `company` сохраняются исходные целочисленные ключи и добавляются публичные UUID. При переносе учётных записей из начальной таблицы `"User"` сохраняются UUID, исходное написание email, bcrypt-хэш и время создания. API сопоставляет email без учёта регистра.

Четвёртая миграция `20261126000000_email_identity` устанавливает уникальность email без учёта регистра. Для базы с уже применёнными первыми тремя миграциями достаточно обычного `migrate deploy`. Перед ней проверяются совпадающие адреса в `users`.

Миграция `20261127000000_bookings_api` связывает ресурсы с организациями, добавляет параметры подтверждения и сведения об отмене. Существующий ресурс получает организацию, если все известные связи с бронями и ответственными указывают на неё. Ресурсы с неоднозначной принадлежностью требуют уточнения в данных перед использованием через API.

## Существующая база с 12 таблицами из GitHub

Этот порядок предназначен для базы, где доменные таблицы уже созданы вручную по схеме коммита `bb27347`. Перед обновлением рабочих данных сохраните резервную копию. Проверьте, что `backend/.env` указывает на нужную базу. До окончания сверки используйте команды ниже из каталога `backend`.

**1. Определите состояние исходной базы.** Выполните SQL через свой клиент PostgreSQL.

```sql
SELECT to_regclass('public."User"') AS bootstrap_users,
       to_regtype('public."Role"') AS bootstrap_role,
       to_regclass('public._prisma_migrations') AS migration_history;
```

Если история существует, проверьте `migration_name`, `finished_at` и `rolled_back_at` в `_prisma_migrations`. Для штатно завершённых миграций отметка уже установлена. Если сохранилась только часть начальных объектов, сначала сверьте её с [исходной миграцией](../backend/prisma/migrations/20261005070911_init/migration.sql).

**2. Сравните таблицы с их версией в GitHub.** Установите `$hasBootstrap` в `$true`, если в первом запросе присутствуют и таблица `"User"`, и тип `"Role"`. Для базы только с 12 доменными таблицами оставьте `$false`. Команды создают временный эталон из истории Git и выводят разницу с подключённой базой.

```powershell
$hasBootstrap = $false
$expected = (git show bb27347:backend/prisma/schema.prisma) -join "`n"
if ($LASTEXITCODE -ne 0) { throw 'Исходный коммит bb27347 недоступен. Получите историю origin/main.' }
if ($hasBootstrap) {
    $initial = (git show f8b4b0f:backend/prisma/schema.prisma) -join "`n"
    $expected += "`n" + $initial.Substring($initial.IndexOf('enum Role'))
}
$reference = Join-Path ([IO.Path]::GetTempPath()) ("sorb-" + [guid]::NewGuid() + ".prisma")
[IO.File]::WriteAllText($reference, $expected, [Text.UTF8Encoding]::new($false))
..\node_modules\.bin\prisma.cmd migrate diff --from-config-datasource --to-schema $reference --script
Remove-Item -LiteralPath $reference
```

Ожидаемый ответ — `This is an empty migration`. Если есть расхождения в таблицах, полях, индексах или внешних ключах, разберите их до регистрации миграции. Дополнительно проверьте ограничение брони, которое Prisma не сравнивает.

```sql
SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
WHERE conrelid = 'public.booking'::regclass AND contype = 'c';
SELECT id FROM booking WHERE time_end <= time_start;
```

В GitHub-схеме исходное выражение `CHECK` отсутствует. В базовой миграции для новых баз выбрано `time_end > time_start`. Для существующих данных сначала разберите все строки из второго запроса. Если равнозначной проверки нет, добавьте `ALTER TABLE booking ADD CONSTRAINT booking_positive_interval CHECK (time_end > time_start)` после проверки данных.

**3. Зарегистрируйте фактическую исходную структуру.** Если `"User"` и `"Role"` отсутствуют, однократно выполните SQL начальной миграции.

```powershell
..\node_modules\.bin\prisma.cmd db execute --file prisma/migrations/20261005070911_init/migration.sql
```

Далее отметьте как применённые только те из первых двух миграций, для которых ещё нет успешной записи. Для подтверждённых 12 таблиц вторая команда записывает историю без повторного создания таблиц.

```powershell
..\node_modules\.bin\prisma.cmd migrate resolve --applied 20261005070911_init
..\node_modules\.bin\prisma.cmd migrate resolve --applied 20261026000000_github_schema
```

**4. Проверьте владельцев и адреса, затем примените обновление.** Каждый запрос ниже должен вернуть пустой результат. При нескольких владельцах или их отсутствии уточните владельца и исправьте связь в `company_owner`. Совпавшие адреса проверьте по учётным записям и согласуйте исправление с их владельцами.

```sql
SELECT c.id, c.name, count(o.id) AS owners
FROM company c LEFT JOIN company_owner o ON o.company_id = c.id
GROUP BY c.id, c.name HAVING count(o.id) <> 1;

SELECT lower(email) AS email, count(*) AS accounts
FROM (SELECT email FROM users UNION ALL SELECT email FROM "User") AS all_accounts
GROUP BY lower(email) HAVING count(*) > 1;
```

```powershell
..\node_modules\.bin\prisma.cmd migrate deploy
..\node_modules\.bin\prisma.cmd migrate status
npm.cmd run db:check
```

Старая связь `users.company_id` переносится в членство. Роли `admin`, `administrator` и `администратор` дают `ADMIN` в прежней организации, остальные участники получают `EMPLOYEE`. Запись в `company_owner` даёт `OWNER`. Ограничение одного владельца устанавливает третья миграция, уникальность email без учёта регистра — четвёртая.

После обновления состав организации и права определяются таблицей `Membership`. Исходные `users.company_id` и `users.role_id` хранят прежние значения для совместимости с импортированными данными. Активные брони учитывают поля `cancelledAt`, `membershipCancelledAt`, последнее решение и срок согласования. Таблица `booking_resource` сохраняет исторические связи отменённых записей.

Если третья или четвёртая миграция остановилась из-за данных, PostgreSQL откатывает транзакцию соответствующей миграции. Сверьте запись об ошибке через `migrate status` и `_prisma_migrations.logs`, устраните причину и проверьте откат. Если в истории осталась неуспешная попытка, разрешите повторный запуск. В следующем примере указана третья миграция. Для ошибки в проверке email используйте `20261126000000_email_identity`.

```powershell
..\node_modules\.bin\prisma.cmd migrate resolve --rolled-back 20261125000000_organization_membership
..\node_modules\.bin\prisma.cmd migrate deploy
..\node_modules\.bin\prisma.cmd migrate status
```
