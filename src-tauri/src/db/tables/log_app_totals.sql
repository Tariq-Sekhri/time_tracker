DELETE FROM log_app_totals;
INSERT INTO log_app_totals(app, duration)
SELECT app, SUM(duration) FROM logs WHERE is_deleted = 0 GROUP BY app;

DROP TRIGGER IF EXISTS log_app_totals_insert;
DROP TRIGGER IF EXISTS log_app_totals_delete;
DROP TRIGGER IF EXISTS log_app_totals_update;

CREATE TRIGGER log_app_totals_insert AFTER INSERT ON logs
WHEN NEW.is_deleted = 0 AND NEW.duration != 0
BEGIN
    INSERT INTO log_app_totals(app, duration) VALUES (NEW.app, NEW.duration)
    ON CONFLICT(app) DO UPDATE SET duration = duration + excluded.duration;
END;

CREATE TRIGGER log_app_totals_delete AFTER DELETE ON logs
WHEN OLD.is_deleted = 0 AND OLD.duration != 0
BEGIN
    UPDATE log_app_totals SET duration = duration - OLD.duration WHERE app = OLD.app;
END;

CREATE TRIGGER log_app_totals_update AFTER UPDATE OF app, duration, is_deleted ON logs
WHEN OLD.app != NEW.app OR OLD.duration != NEW.duration OR OLD.is_deleted != NEW.is_deleted
BEGIN
    -- The recorder's one-second increments update the existing total once.
    UPDATE log_app_totals SET duration = duration - OLD.duration
    WHERE app = OLD.app AND OLD.app != NEW.app AND OLD.is_deleted = 0 AND OLD.duration != 0;

    INSERT INTO log_app_totals(app, duration)
    VALUES (NEW.app,
        CASE WHEN NEW.is_deleted = 0 THEN NEW.duration ELSE 0 END
        - CASE WHEN OLD.app = NEW.app AND OLD.is_deleted = 0 THEN OLD.duration ELSE 0 END)
    ON CONFLICT(app) DO UPDATE SET duration = duration + excluded.duration;
END;
