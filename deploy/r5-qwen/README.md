# R5 Qwen на Windows

Нативный `llama-server.exe` обслуживает `http://127.0.0.1:18086/v1` под псевдонимом `qwen3.6-35b-a3b`. Задание `\Obsidian-R5-Qwen` запускает сервер напрямую, при входе пользователя Windows `WS1570\Admin` или по команде. Оно работает с обычными правами пользователя, без ограничения времени и с тремя повторами запуска через минуту при ошибке. Планировщик управляет процессом независимо от Orca. После перезагрузки Windows задание запускается при входе указанного пользователя.

| Артефакт | Расположение | SHA-256 |
| --- | --- | --- |
| GGUF, 20 542 732 576 байт | `E:\Services\Obsidian-R5-Qwen\models\Qwen3.6-35B-A3B-Q4_K_M.gguf` | `f4ffe03c9139e6a905a5d346f77d9fabdd179367c3280dfd005d1e75ca5ed8c8` |
| llama.cpp `10066 (86a9c79f8)` | `%LOCALAPPDATA%\Microsoft\WinGet\Packages\ggml.llamacpp_Microsoft.Winget.Source_8wekyb3d8bbwe\llama-server.exe` | `f754b860daa7552d44d23ed8caee07b3509dd37a7d16f322642944976f7714cb` |

Вызов использует параметры `E:\Qwen\Start-Qwen-Server.cmd`, включая `Vulkan0`, 99 GPU layers, 33 слоёв MoE на CPU и один слот. Развёртывание отключает веб-интерфейс и `/slots`, добавляет ключ и файл журнала. После проверки 16 384 токенов контекст был поднят до 65 536 для Hermes. Штатный `GET /props` с авторизацией подтвердил 65 536 в слоте. После перезапуска при 65 536 `nvidia-smi` показал 12 851 MiB занятых и 3 145 MiB свободных из 16 303 MiB на RTX 5070 Ti. Это замер всей видеокарты после загрузки в тот момент.

## Запуск и проверка Windows

Из корня проекта в Windows PowerShell 5.1:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deploy/r5-qwen/Install-QwenTask.ps1 -ContextSize 65536
Get-ScheduledTask -TaskName Obsidian-R5-Qwen
powershell.exe -NoProfile -ExecutionPolicy Bypass -File deploy/r5-qwen/Test-QwenApi.ps1 -ExpectedContext 65536
```

Для штатного перезапуска выполните `Stop-ScheduledTask -TaskName Obsidian-R5-Qwen`, дождитесь завершения процесса и освобождения порта `18086`, затем выполните `Start-ScheduledTask -TaskName Obsidian-R5-Qwen`. После готовности `/health` повторите проверку. При необходимости переключить задание на 16 384 повторно запустите установщик с `-ContextSize 16384` и проверьте с `-ExpectedContext 16384`.

Состояние и журнал находятся в `%LOCALAPPDATA%\Obsidian-R5-Qwen`. В каталоге есть `server.log` и `api-key.txt`. Последний создаётся при установке и сохраняется при повторном применении. Доступ к каталогу имеют пользователь задания и `SYSTEM`. На Windows `/health` и `/v1/models` в установленной сборке отвечают без ключа. Генерация и `/props` требуют действующий ключ.

## Перенос модели 9 декабря 2026 года

После независимой приёмки единственный GGUF перенесён с `E:\Qwen\models\Qwen3.6-35B-A3B-Q4_K_M.gguf` в указанный выше серверный каталог. `MoveFileExW` с нулевыми флагами выполнил одно переименование внутри NTFS-тома `E:`. До и после совпали идентификатор файла `0x0000000000000000000b000000011295`, размер, SHA-256 и права. По прежнему пути GGUF отсутствует. `E:\Qwen\Start-Qwen-Server.cmd` по-прежнему ищет модель по этому прежнему пути. [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw)

Задание было штатно остановлено, а файл успешно открыт с эксклюзивным доступом перед переименованием. В действии задания изменился только путь `--model`. После запуска командная строка и журнал PID `41172` подтвердили загрузку с серверного пути. `/health` вернул `ok`, `/props` показал 65 536 токенов, `/v1/chat/completions` вернул `PONG`, а проверочный rootless-контейнер получил `ok` через существующий relay. Определение и права задания, ключ и его права сверены до и после.

На `E:` было и осталось 61 710 725 120 байт свободного места (57,473 GiB). Переименование не высвободило объём модели. Снимки `C:` показали 8 561 364 992 и 8 557 658 112 байт свободного места, разница около 3,54 MiB за время проверки.

В `%LOCALAPPDATA%\Obsidian-R5-Qwen` сохранено точное определение задания до переноса (`task-before-qwen-path-move.xml`). Для обратного переноса оператор может запустить находящийся там `Invoke-QwenModelRelocation.ps1` с параметром `-RestoreOriginalPath`. Он проверит оба пути и хеш, штатно остановит задание, переименует файл обратно, вернёт исходный аргумент `--model` и выполнит проверку API и маршрута.

## Мост для Hermes в Ubuntu-24.04

В этом WSL используется NAT. Linux-клиент не достиг Windows-порта `18086` через адрес шлюза WSL. Межсетевой экран Windows, `portproxy` и настройки WSL менять не требуется. [Accessing network applications with WSL](https://learn.microsoft.com/windows/wsl/networking)

Мост работает по цепочке Hermes → `qwen-relay` → Unix-сокет `/run/user/1000/obsidian-r5-qwen/api.sock` → Windows Python 3.14 через WSL Interop → `127.0.0.1:18086`. Сокет создаёт пользовательский `systemd`, права `0600` на сокете и `0700` на его каталоге. Владелец WSL и rootless Docker имеют UID 1000. UID 0 контейнера relay отображается на UID владельца rootless Docker. [Windows and Linux interoperability](https://learn.microsoft.com/windows/wsl/interop)

В Ubuntu используется rootless Docker и локальный образ `node` по digest из установщика. Мост запускается командой:

```sh
/bin/sh /mnt/e/Project/Obsidian/deploy/r5-qwen/install-relay.sh
```

Мост подключён к внутренней сети `obsidian-r5-qwen` (`10.245.86.0/29`) без опубликованных портов. Доступны `GET /health`, `GET /v1/models` и `POST /v1/chat/completions`. Relay передаёт `Authorization` в нативный `llama-server` и поддерживает потоковые ответы SSE. Для Hermes подключите только его сервис к внешней сети Docker `obsidian-r5-qwen` и задайте custom OpenAI endpoint `http://qwen-relay:18086/v1`, модель `qwen3.6-35b-a3b` и контекст 65 536.

Ключ хранится в `C:\Users\Admin\AppData\Local\Obsidian-R5-Qwen\api-key.txt`. Передайте его отдельным файлом с правами `0600` в каталоге состояния Hermes. Следующий пример копирует ключ без вывода в терминал:

```sh
secret_dir="$HOME/.local/state/obsidian-r5-hermes"
install -d -m 0700 "$secret_dir"
install -m 0600 /mnt/c/Users/Admin/AppData/Local/Obsidian-R5-Qwen/api-key.txt "$secret_dir/openai-api-key"
```

Профиль Hermes может смонтировать этот файл как Compose secret и прочитать его при запуске для настройки bearer-аутентификации. Мост собственную копию ключа не хранит.

## Результат проверки 9 декабря 2026 года

- 16 384 и 65 536 токенов подтверждены на Windows через `/props`. Запрос с синтетическим сообщением вернул `PONG` в обеих конфигурациях.
- Задание с 65 536 штатно остановило PID `36372` и освободило порт. После запуска PID `20472` прошёл проверку `/health`, контекста и генерации. Windows слушает только `127.0.0.1:18086`.
- Из отдельного rootless-контейнера в сети `obsidian-r5-qwen` возвращались `200` на `/health`, нужный псевдоним в `/v1/models`, `401` на генерацию без ключа или с неверным ключом и `404` на `/props`. С действующим ключом SSE вернул `PONG` и `[DONE]` до и после перезапуска Unix-сокета. Из контейнера в стандартной сети `bridge` прямое подключение к IP relay завершилось по таймауту. Проверочный контейнер получает ключ через stdin:

```sh
deployment=/mnt/e/Project/Obsidian/deploy/r5-qwen
image=node@sha256:39859378a4e87a6e23bc950c3c4dc9e13d3892e744d1810e77e79f41863d0b80
docker run --rm -i --pull=never --network obsidian-r5-qwen \
  --mount "type=bind,src=$deployment/test-relay.mjs,dst=/test-relay.mjs,readonly" \
  "$image" node /test-relay.mjs \
  </mnt/c/Users/Admin/AppData/Local/Obsidian-R5-Qwen/api-key.txt
```
