package main

import (
	"log"
	"os"
)

func main() {
	if err := run(); err != nil {
		log.Printf("fatal %v", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := parseRuntimeConfig(os.Args[1:], os.LookupEnv)
	if err != nil {
		return err
	}

	dirLock, err := acquireDataDirLock(cfg.DataDir)
	if err != nil {
		return err
	}
	defer func() { _ = dirLock.Close() }()

	svc := &service{dataDir: cfg.DataDir}
	if err := svc.ensureReady(); err != nil {
		return err
	}

	return startRPC(svc, cfg)
}
