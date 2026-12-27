plugins {
    `java-library`
}

dependencies {
    api(project(":drycommit-core-kt"))
    compileOnly("org.springframework.boot:spring-boot-autoconfigure:4.2.1")
    compileOnly("org.springframework.ai:spring-ai-model:2.1.1")
    compileOnly("dev.langchain4j:langchain4j:1.25.0")

    testImplementation(project(":drycommit-driver-jdbc"))
    testImplementation(project(":drycommit-driver-preflight"))
    testImplementation("com.h2database:h2:2.6.260")
    testImplementation("org.springframework.boot:spring-boot-autoconfigure:4.2.1")
    testImplementation("org.springframework.ai:spring-ai-model:2.1.1")
    testImplementation("dev.langchain4j:langchain4j:1.25.0")
    testImplementation("org.junit.jupiter:junit-jupiter:6.1.3")
    testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}
