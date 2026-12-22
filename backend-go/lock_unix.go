//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

const (
	dataDirLockFileName = ".ai-once.lock"
	errCodeDataDirInUse = "AI_ONCE_DATA_DIR_IN_USE"
)

type dataDirLock struct {
	file *os.File
	path string
}

func acquireDataDirLock(dataDir string) (*dataDirLock, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, fmt.Errorf("create data dir for lock failed: %w", err)
	}
	lockPath := filepath.Join(dataDir, dataDirLockFileName)
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return nil, fmt.Errorf("open data dir lock %s failed: %w", lockPath, err)
	}

	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = file.Close()
		return nil, fmt.Errorf("%s: data dir %s is already locked by another instance (%w)", errCodeDataDirInUse, dataDir, err)
	}

	return &dataDirLock{file: file, path: lockPath}, nil
}

func (l *dataDirLock) Close() error {
	if l == nil || l.file == nil {
		return nil
	}
	_ = syscall.Flock(int(l.file.Fd()), syscall.LOCK_UN)
	err := l.file.Close()
	l.file = nil
	return err
}
