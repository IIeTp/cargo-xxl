PKGS = sqlite3 libevent jansson libsodium libcurl
CFLAGS ?= -O2
WARN = -Wall -Wextra -Wpedantic -Wconversion -Wshadow
CPPFLAGS += -Iinclude $(shell pkg-config --cflags $(PKGS))
LDLIBS += $(shell pkg-config --libs $(PKGS))
.PHONY: all test
all: build/cargo public/index.html

build/cargo.wasm: build-web.sh src/cargo.c src/web.c include/cargo.h
	sh build-web.sh

build/cargo: src/pdf-windows.h $(wildcard src/*.sql) src/server.c src/accounts.c src/ai.c src/market.c src/manual.c src/store.c src/cargo.c src/statement.c include/cargo.h include/store.h include/statement.h include/accounts.h schema.sql
	mkdir -p build
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) src/server.c src/accounts.c src/ai.c src/market.c src/manual.c src/store.c src/cargo.c src/statement.c $(LDFLAGS) $(LDLIBS) $(PLATFORM_LIBS) -pthread -o $@

public/index.html: app/theme.css app/parcel.svg app/toolbar.svg PDD-LICENSES.txt OCR-LICENSES.txt $(wildcard app/*) web/delivery.js build/cargo.wasm build-page.py
	python3 build-page.py

test: all
	$(CC) -std=c23 -Iinclude $(CFLAGS) $(WARN) src/cargo.c tests/test_cargo.c -o build/test_cargo
	./build/test_cargo
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) src/statement.c tests/test_statement.c $(LDLIBS) -o build/test_statement
	./build/test_statement
	python3 tests/test-reconcile.py
	python3 tests/test-theme.py
	node tests/test-pdd-json.cjs
	node tests/verify-web.cjs public/index.html
	node tests/test-waybill.cjs
	node tests/verify-scanner.cjs public/index.html
	python3 tests/test-server.py
	python3 tests/test-accounts.py
	python3 -m unittest discover -s tests -p test_updates.py -v
