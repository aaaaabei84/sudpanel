package com.sudpanel.backup;
import static org.assertj.core.api.Assertions.*;
import java.nio.file.Path;
import java.sql.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
class AdversarialSchemaRegressionTest {
    @TempDir Path dir;
    @Test void missingWalkthroughAndAppearanceTablesAreRejected() throws Exception {
        for(String table : new String[]{"walkthrough_run","walkthrough_attempt","walkthrough_config","ui_appearance"}) {
            try(var current=DriverManager.getConnection("jdbc:sqlite::memory:");var restored=DriverManager.getConnection("jdbc:sqlite::memory:")) {
                current.createStatement().execute("CREATE TABLE "+table+"(id INTEGER PRIMARY KEY)");
                assertThatThrownBy(()->MaintenanceService.compatible(current,restored)).hasMessageContaining("必需表");
                restored.createStatement().execute("CREATE TABLE "+table+"(id INTEGER PRIMARY KEY)");
                MaintenanceService.compatible(current,restored);
            }
        }
    }
    @Test void missingNotNullOrUniqueConstraintsAreRejectedEvenWithValidSqlite() throws Exception {
        for(String definition : new String[]{"id INTEGER PRIMARY KEY,name TEXT UNIQUE", "id INTEGER PRIMARY KEY,name TEXT NOT NULL"}) {
            try(var current=DriverManager.getConnection("jdbc:sqlite::memory:");var restored=DriverManager.getConnection("jdbc:sqlite::memory:")) {
                current.createStatement().execute("CREATE TABLE api_fixture(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
                restored.createStatement().execute("CREATE TABLE api_fixture("+definition+")");
                assertThatThrownBy(()->MaintenanceService.compatible(current,restored)).isInstanceOf(RuntimeException.class);
            }
        }
    }
    @Test void EquivalentUniqueIndexNameAndColumnOrderRemainCompatible() throws Exception {
        try(var current=DriverManager.getConnection("jdbc:sqlite::memory:");var restored=DriverManager.getConnection("jdbc:sqlite::memory:")) {
            current.createStatement().execute("CREATE TABLE api_fixture(id INTEGER PRIMARY KEY,name TEXT NOT NULL UNIQUE)");
            restored.createStatement().execute("CREATE TABLE api_fixture(name TEXT NOT NULL,id INTEGER PRIMARY KEY)");
            restored.createStatement().execute("CREATE UNIQUE INDEX different_index_name ON api_fixture(name)");
            MaintenanceService.compatible(current,restored);
        }
    }
}
