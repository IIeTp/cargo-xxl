PKGS = sqlite3 libevent jansson libsodium libcurl libzstd
CFLAGS ?= -O2
WARN = -Wall -Wextra -Wpedantic -Wconversion -Wshadow
CPPFLAGS += -Iinclude $(shell pkg-config --cflags $(PKGS))
LDLIBS += $(shell pkg-config --libs $(PKGS))
.PHONY: all test
all: build/cargo public/index.html

build/cargo.wasm: build-web.sh src/cargo.c src/web.c include/cargo.h
	sh build-web.sh

SERVER_SOURCES = src/server.c src/requests.c src/accounts.c src/ai.c src/market.c src/manual.c src/store.c src/cargo.c src/statement.c
build/profile-server: CPPFLAGS += -DCARGO_SERVER_TIMING
build/cargo build/profile-server: Makefile src/pdf-windows.h $(wildcard src/*.sql) $(SERVER_SOURCES) $(wildcard include/*.h) schema.sql
	mkdir -p build
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) $(SERVER_SOURCES) $(LDFLAGS) $(LDLIBS) $(PLATFORM_LIBS) -pthread -o $@

public/index.html: app/theme.css app/parcel.svg app/toolbar.svg PDD-LICENSES.txt OCR-LICENSES.txt $(wildcard app/*) web/delivery.js build/cargo.wasm build-page.py
	python3 build-page.py

build/profile-cargo.o: src/cargo.c include/cargo.h
	mkdir -p build
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) -c $< -o $@

build/profile-sql.inc: Makefile schema.sql $(wildcard src/*.sql)
	mkdir -p build
	@for file in $(filter %.sql,$^); do printf '{"%s",(const char[]){\n#embed "../%s" suffix(,)\n0}},\n' "$$file" "$$file"; done >$@

build/profile-callgrind build/profile-callgrind-sqlite: CPPFLAGS += -DCARGO_CALLGRIND -g
build/profile-state build/profile-callgrind build/profile-callgrind-sqlite build/profile-vm: tests/profile-state.c tests/profile-state.h tests/varied.sql tests/mixed-sync.sql build/profile-sql.inc src/store.c src/manual.c src/market.c build/profile-cargo.o src/accounts.c $(wildcard include/*.h src/*.sql) schema.sql
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) -D_POSIX_C_SOURCE=200809L -include tests/profile-state.h tests/profile-state.c src/store.c src/manual.c src/market.c build/profile-cargo.o src/accounts.c $(LDFLAGS) $(LDLIBS) $(PLATFORM_LIBS) -o $@

.PHONY: test-callgrind
test-callgrind: build/profile-callgrind
	python3 tests/test-profile-instructions.py

# Optional instrumentation uses a separate SQLite amalgamation. Counting VM
# operations changes the cost of each step, so keep it out of normal timings.
SQLITE_DIR ?= build/sqlite
build/profile-sqlite.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p build
	$(CC) $(CFLAGS) -DSQLITE_ENABLE_STMT_SCANSTATUS -DSQLITE_ENABLE_BYTECODE_VTAB -DSQLITE_ENABLE_DBSTAT_VTAB -c $< -o $@

build/profile-vm build/profile-callgrind-sqlite: PKGS := $(filter-out sqlite3,$(PKGS))
build/profile-vm: CPPFLAGS += -DCARGO_PROFILE_VM -I$(SQLITE_DIR)
build/profile-vm: LDLIBS += build/profile-sqlite.o -lm -ldl -pthread
build/profile-vm: build/profile-sqlite.o

.PHONY: test-vm
test-vm: build/profile-vm
	python3 tests/test-profile-vm.py

# Give internal SQLite functions names without the VM counters.
build/sqlite-symbols.o: $(SQLITE_DIR)/sqlite3.c $(SQLITE_DIR)/sqlite3.h
	mkdir -p build
	$(CC) $(CFLAGS) -g -DSQLITE_ENABLE_DBSTAT_VTAB -c $< -o $@

build/profile-callgrind-sqlite: CPPFLAGS += -I$(SQLITE_DIR)
build/profile-callgrind-sqlite: LDLIBS += build/sqlite-symbols.o -lm -ldl -pthread
build/profile-callgrind-sqlite: build/sqlite-symbols.o

.PHONY: test-callgrind-sqlite
test-callgrind-sqlite: build/profile-callgrind-sqlite
	python3 tests/test-profile-instructions.py --sqlite-source

test: all build/profile-state build/profile-server
	python3 tests/test-profile-state.py
	$(CC) -std=c23 -Iinclude $(CFLAGS) $(WARN) src/cargo.c tests/test_cargo.c -o build/test_cargo
	./build/test_cargo
	$(CC) -std=c23 $(CPPFLAGS) $(CFLAGS) $(WARN) src/statement.c tests/test_statement.c $(LDLIBS) -o build/test_statement
	./build/test_statement
	python3 tests/test-reconcile.py
	python3 tests/test-profile-store.py
	python3 tests/test-profile-statement.py
	python3 tests/test-concurrency.py
	python3 tests/test-theme.py
	node tests/test-pdd-json.cjs
	node tests/verify-web.cjs public/index.html
	node tests/test-waybill.cjs
	node tests/verify-scanner.cjs public/index.html
	python3 tests/test-server.py
	python3 tests/test-accounts.py
	python3 -m unittest discover -s tests -p test_updates.py -v
