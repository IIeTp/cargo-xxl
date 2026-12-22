**MikroTik Apps** — шаблон mikrotik.yaml для переноса готовой базы, HTTPS через прокси маршрутизатора и закрытая регистрация. Образ ghcr.io/iietp/cargo-xxl:1.0.1 поддерживает три архитектуры.\n\n**Windows x64** — распакуйте ZIP и запустите CargoXXL.exe.

**Linux** — выберите ZIP для своей архитектуры, установите зависимости по [инструкции](https://github.com/IIeTp/cargo-xxl#linux) и запустите start.sh.

**Docker и MikroTik** — используйте архив container для вашей архитектуры. Подключайте постоянный том в /data. Перед импортом на маршрутизатор распакуйте gzip до .tar.

В поставке нет пользовательской базы. При первом запуске сервер создаёт её отдельно от программы. Перед обновлением сохраните копию каталога данных вместе с ключом.

[Руководство](https://github.com/IIeTp/cargo-xxl) · [Расширения Firefox и Chromium](https://github.com/IIeTp/cargo-xxl-extensions/releases/latest)
