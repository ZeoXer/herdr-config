APP := bin/HerdrCalendar.app

build:
	mkdir -p $(APP)/Contents/MacOS
	cp Info.plist $(APP)/Contents/Info.plist
	swiftc -swift-version 5 -O -module-cache-path /tmp/swift-module-cache -o $(APP)/Contents/MacOS/herdr-calendar main.swift
	codesign --force --sign - --identifier dev.herdr.mods.calendar $(APP)

.PHONY: build
