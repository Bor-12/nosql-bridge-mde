package dev.borja.nosqlbridge.mongodb;

import java.time.Duration;

import jakarta.validation.constraints.NotBlank;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.validation.annotation.Validated;
import org.springframework.context.annotation.Lazy;

@Validated
@Lazy
@ConfigurationProperties("bridge.mongodb")
public record MongoProperties(@NotBlank(message = "bridge.mongodb.uri must not be blank.") String uri,
        Duration socketReadTimeout) {
    public MongoProperties {
        if (socketReadTimeout != null
                && (socketReadTimeout.compareTo(Duration.ofMillis(1)) < 0
                        || socketReadTimeout.compareTo(Duration.ofMillis(Integer.MAX_VALUE)) > 0)) {
            throw new IllegalArgumentException("MongoDB socket read timeout must be a positive number of milliseconds.");
        }
    }
}
